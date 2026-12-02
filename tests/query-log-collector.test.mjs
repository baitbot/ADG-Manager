import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import YAML from 'yaml'
import { QueryLogCollector } from '../server/query-log-collector.ts'
import { QueryLogStore } from '../server/query-log-store.ts'

function entries(count, newest = Date.now() - 60_000, prefix = 'query') {
  return Array.from({ length: count }, (_, index) => ({
    time: new Date(newest - index * 10).toISOString(),
    question: { name: `${prefix}-${index}.example`, type: 'A' },
    reason: 'NotFilteredNotFound',
    client: '192.0.2.1',
  }))
}

function timeKey(time) {
  return time.replace(/\.(\d+)Z$/, (_, fraction) => `.${fraction.padEnd(9, '0')}Z`)
}

async function until(condition, timeoutMs = 4_000) {
  const deadline = performance.now() + timeoutMs
  do {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  } while (performance.now() < deadline)
  assert.ok(condition(), `Collection did not reach the expected state within ${timeoutMs} ms.`)
}

async function fixture(t, initialEntries, intercept, readResourceUsage = () => ({ cpuPercent: 0, memoryPercent: 0 })) {
  const directory = await mkdtemp(join(tmpdir(), 'adg-collector-'))
  const store = await QueryLogStore.open(join(directory, 'logs.sqlite'))
  const requests = []
  let records = initialEntries
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push(url)
      const overridden = await intercept?.(url, request)
      if (overridden) return overridden
      const cursor = url.searchParams.get('older_than')
      const data = [...records]
        .sort((left, right) => timeKey(right.time).localeCompare(timeKey(left.time)))
        .filter((entry) => !cursor || timeKey(entry.time) < timeKey(cursor))
        .slice(0, Number(url.searchParams.get('limit')))
      return Response.json({ data, oldest: data.at(-1)?.time ?? '' })
    },
  })
  const config = {
    schema_version: 1,
    query_log_retention_days: 30,
    servers: [
      { id: 'dns', name: 'DNS', url: `http://127.0.0.1:${upstream.port}`, username: '', password: '', enabled: true },
    ],
  }
  const collector = new QueryLogCollector(store, readResourceUsage)
  collector.configure(config)
  t.after(async () => {
    await collector.stop()
    upstream.stop(true)
    await rm(directory, { recursive: true, force: true })
  })
  return {
    collector,
    store,
    requests,
    config,
    upstream,
    setEntries: (next) => {
      records = next
    },
  }
}

test('live polling stays at one second when host CPU is normal', async (t) => {
  const f = await fixture(t, entries(1))
  f.collector.start()
  await until(() => f.requests.filter((url) => !url.searchParams.has('older_than')).length >= 1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(f.requests.filter((url) => !url.searchParams.has('older_than')).length, 1)
  await until(() => f.requests.filter((url) => !url.searchParams.has('older_than')).length >= 2)
})

test('high host CPU throttles pulls and resumes collection when load falls', async (t) => {
  let cpuUsage = 90
  const f = await fixture(t, entries(205), undefined, () => ({ cpuPercent: cpuUsage, memoryPercent: 0 }))
  f.collector.start()
  await until(() => f.requests.length >= 1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(f.requests.length, 1)
  cpuUsage = 0
  await until(() => f.requests.length >= 2)
})

test('high host RAM throttles query-log pulls', async (t) => {
  const f = await fixture(t, entries(205), undefined, () => ({ cpuPercent: 0, memoryPercent: 90 }))
  f.collector.start()
  await until(() => f.requests.length >= 1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(f.requests.length, 1)
})

test('latest-page metrics come from ingestion and are not replaced by history writes or failures', async (t) => {
  const records = entries(205)
  let unavailable = false
  const f = await fixture(t, records, async (url) => {
    if (!url.searchParams.has('older_than')) await Bun.sleep(15)
    return unavailable ? new Response(null, { status: 503 }) : undefined
  })
  const ingest = f.store.ingest.bind(f.store)
  f.store.ingest = async (serverId, page, retentionDays) => {
    const duration = await ingest(serverId, page, retentionDays)
    assert.ok(Number.isFinite(duration) && duration >= 0)
    return page[0]?.time === records[0].time ? 2.5 : 99
  }
  f.collector.start()
  await until(() => f.store.count('dns') === 205 && f.collector.status('dns')?.timings)
  assert.ok(f.collector.status('dns').timings.dnsFetchMs >= 10)
  assert.equal(f.collector.status('dns').timings.databaseWriteMs, 2.5)
  unavailable = true
  await until(() => f.collector.status('dns').status === 'offline')
  assert.equal(f.collector.status('dns').timings, undefined)
})

test('live polling catches more than 100 records after history finishes and after downtime', async (t) => {
  const original = entries(1)
  let unavailable = false
  const f = await fixture(t, original, () => (unavailable ? new Response(null, { status: 503 }) : undefined))
  f.collector.start()
  await until(() => f.requests.some((url) => url.searchParams.has('older_than')))
  const burst = entries(305, Date.now() - 10_000, 'burst')
  f.setEntries([...burst, ...original])
  unavailable = true
  await until(() => f.collector.status('dns').status === 'offline')
  unavailable = false
  await until(() => f.store.count('dns') === 306 && f.collector.status('dns').status === 'online')
  assert.ok(f.requests.every((url) => !url.searchParams.has('offset')))
})

test('anchored history pagination is not shifted by concurrent arrivals', async (t) => {
  const original = entries(205)
  const added = entries(100, Date.now() - 10_000, 'arrival')
  let shifted = false
  let f
  f = await fixture(t, original, (url) => {
    if (url.searchParams.has('older_than') && !shifted) {
      shifted = true
      f.setEntries([...added, ...original])
    }
  })
  f.collector.start()
  await until(() => f.store.count('dns') >= 305)
  f.setEntries([...added, ...original])
  await until(() => f.store.count('dns') === 305)
  assert.ok(f.store.load('dns').some((entry) => entry.question.name === 'query-204.example'))
})

test('latest page is immediately readable and live polls continue during delayed backfill', async (t) => {
  let release
  const delayed = new Promise((resolve) => {
    release = resolve
  })
  const original = entries(205)
  const f = await fixture(t, original, async (url) => {
    if (url.searchParams.get('older_than') === original[99].time) await delayed
  })
  t.after(() => release())
  f.collector.start()
  await until(() => f.store.count('dns') === 100 && f.collector.status('dns')?.status === 'online')
  assert.equal(f.store.count('dns'), 100)
  assert.equal(f.collector.status('dns').status, 'online')
  await until(() => f.requests.some((url) => url.searchParams.get('older_than') === original[99].time))
  f.setEntries([...entries(10, Date.now() - 10_000, 'live'), ...original])
  await until(() => f.store.count('dns') >= 110)
  release()
  await until(() => f.store.count('dns') === 215)
})

test('latest-page polls run continuously while a live catch-up page is delayed', async (t) => {
  let releaseCatchup
  let beginCatchup
  const delayedCatchup = new Promise((resolve) => {
    releaseCatchup = resolve
  })
  const catchupStarted = new Promise((resolve) => {
    beginCatchup = resolve
  })
  const original = entries(1)
  const f = await fixture(t, original, async (url) => {
    if (url.searchParams.get('older_than') === catchupCursor) {
      beginCatchup()
      await delayedCatchup
    }
  })
  let catchupCursor
  t.after(() => releaseCatchup())
  f.collector.start()
  await until(() => f.requests.filter((url) => !url.searchParams.has('older_than')).length >= 2)

  const burst = entries(205, Date.now() - 10_000, 'burst')
  catchupCursor = burst[99].time
  f.setEntries([...burst, ...original])
  await catchupStarted

  const latestPollCount = () => f.requests.filter((url) => !url.searchParams.has('older_than')).length
  const beforeNewArrival = latestPollCount()
  f.setEntries([...entries(1, Date.now() + 10_000, 'fresh'), ...burst, ...original])
  await until(() => f.store.load('dns').some((entry) => entry.question.name === 'fresh-0.example'))
  await until(() => latestPollCount() >= beforeNewArrival + 2)
  assert.equal(f.collector.status('dns').status, 'online')

  releaseCatchup()
  await until(() => f.store.count('dns') === 207)
})

test('shutdown cancels active page requests and prevents subsequent polls', async (t) => {
  let release
  const delayed = new Promise((resolve) => {
    release = resolve
  })
  const f = await fixture(t, entries(205), async (url) => {
    if (url.searchParams.has('older_than')) await delayed
  })
  t.after(() => release())
  f.collector.start()
  await until(() => f.requests.some((url) => url.searchParams.has('older_than')))
  await Promise.race([
    f.collector.stop(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Shutdown did not cancel fetch.')), 500)),
  ])
  release()
  const count = f.requests.length
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(f.requests.length, count)
  assert.equal(f.store.count('dns'), 100)
})

test('reconfiguration cancels obsolete work without suppressing replacement history', async (t) => {
  let release
  const delayed = new Promise((resolve) => {
    release = resolve
  })
  const old = await fixture(t, entries(205), async (url) => {
    if (url.searchParams.has('older_than')) await delayed
  })
  const replacement = await fixture(t, entries(205, Date.now() - 10_000, 'replacement'))
  t.after(() => release())
  old.collector.start()
  await until(() => old.requests.some((url) => url.searchParams.has('older_than')))
  old.collector.configure(replacement.config)
  old.collector.start()
  release()
  await until(
    () => old.store.load('dns').filter((entry) => entry.question.name.startsWith('replacement')).length === 205,
  )
  assert.equal(old.store.load('dns').filter((entry) => entry.question.name.startsWith('query')).length, 100)
  assert.equal(old.collector.status('dns').status, 'online')
  assert.ok(replacement.requests.some((url) => url.searchParams.has('older_than')))
})

test('non-advancing cursors fail visibly and are retried rather than completing history', async (t) => {
  const original = entries(205)
  let broken = true
  const f = await fixture(t, original, (url) => {
    if (broken && url.searchParams.has('older_than'))
      return Response.json({ data: original.slice(0, 100), oldest: original[99].time })
  })
  f.collector.start()
  await until(() => !!f.collector.status('dns')?.error)
  assert.equal(f.store.count('dns'), 100)
  broken = false
  f.collector.start()
  await until(() => f.store.count('dns') === 205)
  await until(() => !f.collector.status('dns')?.error)
})

test('pagination preserves nanosecond timestamps rather than rounding to milliseconds', async (t) => {
  const prefix = new Date(Date.now() - 60_000).toISOString().slice(0, 19)
  const original = entries(205).map((entry, index) => ({
    ...entry,
    time: `${prefix}.${String(900_000_000 - index).padStart(9, '0')}Z`,
  }))
  const f = await fixture(t, original)
  f.collector.start()
  await until(() => f.store.count('dns') === 205)
  assert.ok(f.requests.some((url) => url.searchParams.get('older_than') === original[99].time))
})

test('malformed timestamps and oversized pages do not write unvalidated records', async (t) => {
  const malformed = await fixture(t, [], () => Response.json({ data: [{ time: 'invalid' }] }))
  malformed.collector.start()
  await until(() => malformed.collector.status('dns')?.status === 'offline')
  assert.equal(malformed.store.count('dns'), 0)
  const oversized = await fixture(t, [], () => Response.json({ data: entries(101) }))
  oversized.collector.start()
  await until(() => oversized.collector.status('dns')?.status === 'offline')
  assert.equal(oversized.store.count('dns'), 0)
})

test('query-log redirects are rejected instead of following authenticated requests', async (t) => {
  let f
  f = await fixture(t, entries(1), (url) => {
    if (url.pathname === '/control/querylog')
      return Response.redirect(`http://127.0.0.1:${f.upstream.port}/redirect-target`, 302)
  })
  f.collector.start()
  await until(() => f.collector.status('dns')?.status === 'offline')
  assert.equal(f.requests.some((url) => url.pathname === '/redirect-target'), false)
})

test('SIGTERM stops the actual API process during an active historical request', { timeout: 35_000 }, async (t) => {
  let release
  const delayed = new Promise((resolve) => {
    release = resolve
  })
  const f = await fixture(t, entries(205), async (url) => {
    if (url.searchParams.has('older_than')) await delayed
  })
  const directory = await mkdtemp(join(tmpdir(), 'adg-collector-shutdown-'))
  const configPath = join(directory, 'config.yml')
  await writeFile(configPath, YAML.stringify(f.config))
  const child = Bun.spawn([process.execPath, 'run', resolve('server.ts')], {
    cwd: directory,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      API_PORT: '0',
      LOG_LEVEL: 'info',
      CONFIG_FILE: configPath,
      QUERY_LOG_DB_FILE: join(directory, 'logs.sqlite'),
      SESSION_DB_FILE: join(directory, 'sessions.sqlite'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const childHasExited = () => child.exitCode !== null || child.signalCode !== null
  const stopChild = async () => {
    if (!childHasExited()) child.kill('SIGKILL')
    await child.exited
  }
  t.after(async () => {
    release()
    await stopChild()
    await rm(directory, { recursive: true, force: true })
  })
  let waitingFor = 'first live request'
  try {
    await until(() => childHasExited() || f.requests.length > 0, 15_000)
    assert.equal(child.exitCode ?? child.signalCode, null, 'API exited during startup')
    waitingFor = 'historical request'
    // Give backfill its own budget: the real API may pace requests five seconds apart.
    await until(() => childHasExited() || f.requests.some((url) => url.searchParams.has('older_than')), 15_000)
    assert.equal(child.exitCode ?? child.signalCode, null, 'API exited before reaching backfill')
  } catch (error) {
    const exitStatus = child.exitCode ?? child.signalCode ?? 'still running'
    await stopChild()
    const childLogs = (await output).join('\n').trim()
    const requests = f.requests.map((url) => url.search).join(', ') || 'none'
    throw new Error(`Waiting for ${waitingFor}: ${error.message}\nAPI: ${exitStatus}\nRequests: ${requests}\n${childLogs}`)
  }
  child.kill('SIGTERM')
  await Promise.race([
    child.exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('API remained alive after SIGTERM.')), 1_000)),
  ])
  const count = f.requests.length
  release()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(f.requests.length, count)
})
