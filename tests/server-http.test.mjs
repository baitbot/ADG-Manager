import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Database } from 'bun:sqlite'
import { readDashboardResponse } from './dashboard-fixture.mjs'

// On a busy runner, live polling and pagination share one upstream slot every five seconds.
const livePollWaitAttempts = 750
const catchupWaitAttempts = 1_500
const directory = await mkdtemp(join(tmpdir(), 'adg-server-test-'))
process.env.HOST = '127.0.0.1'
process.env.API_PORT = '0'
process.env.CONFIG_FILE = join(directory, 'config.yml')
process.env.QUERY_LOG_DB_FILE = join(directory, 'query-logs.sqlite')
process.env.SESSION_DB_FILE = join(directory, 'manager-sessions.sqlite')
process.env.CONFIG_WRITE_TOKEN = 'test-write-token-that-is-long-enough-12345'
process.env.LOG_LEVEL = 'error'

let filteringRules = []
let accessList = { allowed_clients: [], disallowed_clients: [] }
let queryLogUnavailable = false
let holdQueryLogRequests = false
let releaseQueryLogRequests
const queryLogRequestGate = new Promise((resolve) => {
  releaseQueryLogRequests = resolve
})
let signalPausedQueryLogRequest
const pausedQueryLogRequest = new Promise((resolve) => {
  signalPausedQueryLogRequest = resolve
})
const queryLogCursors = []
const firstQueryTime = Date.now() - 30_000
let queryEntries = [
  {
    time: new Date(firstQueryTime).toISOString(),
    question: { name: 'example.org', type: 'A' },
    reason: 'FilteredBlackList',
    client: '192.0.2.1',
  },
]
const upstream = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === '/control/querylog') {
      await Bun.sleep(15)
      const olderThan = url.searchParams.get('older_than')
      queryLogCursors.push(olderThan)
      if (holdQueryLogRequests) {
        signalPausedQueryLogRequest()
        await queryLogRequestGate
      }
      const limit = Number(url.searchParams.get('limit') ?? 100)
      const entries = [...queryEntries]
        .sort((left, right) => Date.parse(right.time) - Date.parse(left.time))
        .filter((entry) => !olderThan || Date.parse(entry.time) < Date.parse(olderThan))
        .slice(0, limit)
      return queryLogUnavailable
        ? new Response('Unavailable', { status: 503 })
        : Response.json({ data: entries, oldest: entries.at(-1)?.time ?? '' })
    }
    if (url.pathname === '/control/filtering/check_host') return Response.json({ reason: 'FilteredBlackList' })
    if (url.pathname === '/control/clients/find') {
      const client = url.searchParams.get('ip0')
      return Response.json([{ [client]: { disallowed: false, disallowed_rule: '' } }])
    }
    if (url.pathname === '/control/filtering/status' && request.method === 'GET')
      return Response.json({ user_rules: filteringRules })
    if (url.pathname === '/control/filtering/set_rules' && request.method === 'POST') {
      filteringRules = (await request.json()).rules
      return new Response(null, { status: 204 })
    }
    if (url.pathname === '/control/access/list' && request.method === 'GET') return Response.json(accessList)
    if (url.pathname === '/control/access/set' && request.method === 'POST') {
      accessList = await request.json()
      return new Response(null, { status: 204 })
    }
    return new Response('Not found', { status: 404 })
  },
})

const { server } = await import('../server.ts')
const baseUrl = `http://127.0.0.1:${server.port}`

test('server routes config reads, authenticated writes, validation, and filtering checks', { timeout: 90_000 }, async (t) => {
  t.after(async () => {
    server.stop(true)
    upstream.stop(true)
    await rm(directory, { recursive: true, force: true })
  })

  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200)
  for (const [path, method] of [
    ['/api/health', 'POST'],
    ['/api/session', 'PUT'],
    ['/api/config', 'POST'],
  ]) {
    const unsupported = await fetch(`${baseUrl}${path}`, { method })
    assert.equal(unsupported.status, 404)
    assert.deepEqual(await unsupported.json(), { error: 'Not found.' })
  }
  assert.equal((await fetch(`${baseUrl}/api/config`)).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/session`)).status, 401)
  const missingSessionMarker = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
    body: JSON.stringify({ token: process.env.CONFIG_WRITE_TOKEN }),
  })
  assert.equal(missingSessionMarker.status, 403)
  const invalidSession = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Manager-Request': '1' },
    body: JSON.stringify({ token: 'invalid' }),
  })
  assert.equal(invalidSession.status, 401)
  const createdSession = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://manager.example',
      'X-Manager-Request': '1',
    },
    body: JSON.stringify({ token: process.env.CONFIG_WRITE_TOKEN }),
  })
  assert.equal(createdSession.status, 200)
  const sessionCookieHeader = createdSession.headers.get('set-cookie')
  assert.match(sessionCookieHeader, /HttpOnly/)
  assert.match(sessionCookieHeader, /SameSite=Strict/)
  assert.match(sessionCookieHeader, /Path=\/api/)
  assert.match(sessionCookieHeader, /Secure/)
  assert.match(sessionCookieHeader, /Max-Age=5184000/)
  const sessionCookie = sessionCookieHeader.split(';', 1)[0]
  const sessionHeaders = { Cookie: sessionCookie }
  const restoredSession = await fetch(`${baseUrl}/api/session`, { headers: sessionHeaders })
  assert.equal(restoredSession.status, 200)
  assert.ok((await restoredSession.json()).expiresAt > Date.now())

  const initial = await fetch(`${baseUrl}/api/config`, {
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
  })
  assert.equal(initial.status, 200)
  assert.equal((await initial.json()).servers.length, 0)
  assert.ok(initial.headers.get('x-request-id'))

  const denied = await fetch(`${baseUrl}/api/config`, { method: 'PUT', body: '{}' })
  assert.equal(denied.status, 401)
  const blockedCrossSiteWrite = await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Cookie: sessionCookie, 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
    body: '{}',
  })
  assert.equal(blockedCrossSiteWrite.status, 403)

  const invalid = await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    body: JSON.stringify({ schema_version: 2, servers: [] }),
  })
  assert.equal(invalid.status, 400)

  const saved = await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    body: JSON.stringify({ schema_version: 1, servers: [] }),
  })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).query_log_retention_days, 30)

  const upstreamConfig = {
    schema_version: 1,
    query_log_retention_days: 1,
    servers: [
      {
        id: 'home-dns',
        name: 'Home DNS',
        url: `http://127.0.0.1:${upstream.port}`,
        username: '',
        password: '',
        enabled: true,
      },
    ],
  }
  const configured = await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    body: JSON.stringify(upstreamConfig),
  })
  assert.equal(configured.status, 200)

  const readHeaders = sessionHeaders
  assert.equal((await fetch(`${baseUrl}/api/dashboard`)).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/query-log/home-dns`)).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/query-log/home-dns`, { headers: readHeaders })).status, 200)
  let initialQueryLog
  for (let attempt = 0; attempt < livePollWaitAttempts; attempt += 1) {
    const queryLog = await fetch(`${baseUrl}/api/query-log/home-dns`, { headers: readHeaders })
    assert.equal(queryLog.status, 200)
    initialQueryLog = await queryLog.json()
    if (initialQueryLog.entries.length === 1 && initialQueryLog.timings) break
    await Bun.sleep(20)
  }
  assert.equal(initialQueryLog.entries.length, 1)
  assert.ok(initialQueryLog.timings)

  queryEntries = [
    ...queryEntries,
    {
      time: new Date(firstQueryTime + 1_000).toISOString(),
      question: { name: 'new.example.org', type: 'AAAA' },
      reason: 'NotFilteredWhiteList',
      client: '192.0.2.1',
    },
  ]
  await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    body: JSON.stringify(upstreamConfig),
  })
  let warmResult
  for (let attempt = 0; attempt < livePollWaitAttempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    const response = await fetch(`${baseUrl}/api/query-log/home-dns`, { headers: readHeaders })
    warmResult = await response.json()
    if (warmResult.total >= 2) break
  }
  assert.ok(warmResult.total >= 2)
  assert.ok(warmResult.timings.dnsFetchMs >= 10)
  assert.ok(Number.isFinite(warmResult.timings.databaseWriteMs))
  assert.ok(warmResult.timings.databaseWriteMs >= 0)
  holdQueryLogRequests = true
  let incremental
  try {
    await pausedQueryLogRequest
    warmResult = await (await fetch(`${baseUrl}/api/query-log/home-dns`, { headers: readHeaders })).json()
    const upstreamPollCount = queryLogCursors.length
    const dashboard = await fetch(`${baseUrl}/api/dashboard`, { headers: readHeaders })
    assert.equal(dashboard.status, 200)
    assert.equal(dashboard.headers.get('cache-control'), 'no-store')
    assert.match(dashboard.headers.get('content-type'), /application\/x-ndjson/)
    assert.equal(dashboard.headers.get('x-accel-buffering'), 'no')
    const summary = await readDashboardResponse(dashboard)
    assert.equal(summary.range.end - summary.range.start, 24 * 60 * 60 * 1_000)
    assert.equal(summary.totals.requestCount, 2)
    assert.equal(summary.totals.blockedCount, 1)
    assert.equal(summary.servers[0].status, 'online')
    assert.equal(summary.servers[0].metrics.requestCount, 2)
    assert.equal('entries' in summary.servers[0], false)
    assert.ok(JSON.stringify(summary).length < 3_000)
    const rankingUrl = new URL('/api/dashboard/ranking', baseUrl)
    rankingUrl.search = new URLSearchParams({
      ...summary.range, server: 'home-dns', kind: 'client', outcome: 'blocked', value: '192.0.2.1',
    })
    assert.equal((await fetch(rankingUrl)).status, 401)
    for (const [outcome, expectedDomain] of [['blocked', 'example.org'], ['allowed', 'new.example.org']]) {
      rankingUrl.searchParams.set('outcome', outcome)
      const response = await fetch(rankingUrl, { headers: readHeaders })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const { requests } = await response.json()
      assert.deepEqual(requests.map(({ serverId, entry }) => [serverId, entry.question.name]), [['home-dns', expectedDomain]])
    }
    rankingUrl.searchParams.set('kind', 'domain')
    rankingUrl.searchParams.set('value', 'example.org')
    const wrongOutcome = await fetch(rankingUrl, { headers: readHeaders })
    assert.deepEqual((await wrongOutcome.json()).requests, [])
    rankingUrl.searchParams.set('server', 'missing')
    assert.equal((await fetch(rankingUrl, { headers: readHeaders })).status, 404)

    const linkedLogUrl = new URL('/api/query-log/home-dns', baseUrl)
    linkedLogUrl.search = new URLSearchParams({
      ...summary.range, limit: '1', domain: 'example.org', client: '192.0.2.1', outcome: 'blocked',
    })
    const linkedLog = await (await fetch(linkedLogUrl, { headers: readHeaders })).json()
    assert.equal(linkedLog.total, 1)
    assert.equal(linkedLog.paged, true)
    assert.equal(linkedLog.nextCursor, null)
    assert.deepEqual(linkedLog.entries.map((entry) => entry.question.name), ['example.org'])
    linkedLogUrl.searchParams.set('client', '192.0.2.99')
    assert.equal((await (await fetch(linkedLogUrl, { headers: readHeaders })).json()).total, 0)
    linkedLogUrl.searchParams.delete('client')
    assert.equal((await fetch(linkedLogUrl, { headers: readHeaders })).status, 400)
    assert.equal(queryLogCursors.length, upstreamPollCount)
    incremental = await fetch(`${baseUrl}/api/query-log/home-dns?since=${firstQueryTime}`, {
      headers: readHeaders,
    })
    assert.equal(queryLogCursors.length, upstreamPollCount)
  } finally {
    releaseQueryLogRequests()
    holdQueryLogRequests = false
  }
  assert.equal(incremental.status, 200)
  const incrementalResult = await incremental.json()
  assert.equal(incrementalResult.incremental, true)
  assert.equal(incrementalResult.total, 2)
  assert.deepEqual(incrementalResult.timings, warmResult.timings)
  assert.deepEqual(
    incrementalResult.entries.map((entry) => entry.question.name),
    ['new.example.org', 'example.org'],
  )

  const latestOnly = await fetch(`${baseUrl}/api/query-log/home-dns?since=${firstQueryTime + 1_000}`, {
    headers: readHeaders,
  })
  assert.deepEqual(
    (await latestOnly.json()).entries.map((entry) => entry.question.name),
    ['new.example.org'],
  )
  assert.equal((await fetch(`${baseUrl}/api/query-log/home-dns?since=invalid`, { headers: readHeaders })).status, 400)

  const firstPage = await fetch(`${baseUrl}/api/query-log/home-dns?limit=1`, { headers: readHeaders })
  const firstPageResult = await firstPage.json()
  assert.equal(firstPageResult.paged, true)
  assert.ok(firstPageResult.timings.dnsFetchMs >= 10)
  assert.ok(Number.isFinite(firstPageResult.timings.databaseWriteMs))
  assert.equal(firstPageResult.total, 2)
  assert.equal(firstPageResult.entries.length, 1)
  assert.equal(firstPageResult.entries[0].question.name, 'new.example.org')
  assert.ok(firstPageResult.nextCursor)
  const olderPage = await fetch(
    `${baseUrl}/api/query-log/home-dns?before=${firstPageResult.nextCursor.timestamp}&beforeKey=${firstPageResult.nextCursor.key}&limit=1`,
    { headers: readHeaders },
  )
  const olderPageResult = await olderPage.json()
  assert.equal(olderPageResult.total, 2)
  assert.ok(olderPageResult.timings.dnsFetchMs >= 10)
  assert.ok(Number.isFinite(olderPageResult.timings.databaseWriteMs))
  assert.equal(olderPageResult.entries[0].question.name, 'example.org')
  assert.equal(olderPageResult.nextCursor, null)
  assert.equal((await fetch(`${baseUrl}/api/query-log/home-dns?limit=1001`, { headers: readHeaders })).status, 400)

  const dateRangeQuery = `start=${firstQueryTime}&end=${firstQueryTime + 1_000}`
  assert.equal((await fetch(`${baseUrl}/api/query-log/home-dns?${dateRangeQuery}`)).status, 401)
  for (const [bounds, expected] of [
    [dateRangeQuery, ['example.org']],
    [`start=${firstQueryTime + 1_000}`, ['new.example.org']],
    [`end=${firstQueryTime + 1_000}`, ['example.org']],
    [`start=${firstQueryTime + 2_000}`, []],
    [`${dateRangeQuery}&since=${firstQueryTime + 1_000}`, []],
  ]) {
    const response = await fetch(`${baseUrl}/api/query-log/home-dns?${bounds}&limit=1`, { headers: readHeaders })
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.deepEqual(
      result.entries.map((entry) => entry.question.name),
      expected,
    )
    assert.equal(result.total, bounds.includes('since=') ? 1 : expected.length)
    assert.equal(result.nextCursor, bounds.includes('since=') ? undefined : null)
  }
  const boundedOlder = await fetch(
    `${baseUrl}/api/query-log/home-dns?start=${firstQueryTime + 1_000}&before=${firstPageResult.nextCursor.timestamp}&beforeKey=${firstPageResult.nextCursor.key}&limit=1`,
    { headers: readHeaders },
  )
  const boundedOlderResult = await boundedOlder.json()
  assert.deepEqual(boundedOlderResult.entries, [])
  assert.equal(boundedOlderResult.total, 1)
  for (const bounds of ['start=invalid', 'end=-1', 'start=', 'end= ', 'start=1.5', 'start=2&end=1', 'start=1&end=1']) {
    const rejected = await fetch(`${baseUrl}/api/query-log/home-dns?${bounds}`, { headers: readHeaders })
    assert.equal(rejected.status, 400)
    assert.deepEqual(await rejected.json(), {
      error: 'Date bounds must be non-negative timestamps, with start before end.',
    })
  }
  for (const [query, error] of [
    ['since=invalid&start=invalid', 'The query-log cursor must be a non-negative timestamp.'],
    ['limit=0&start=invalid', 'The query-log page size must be between 1 and 1000.'],
    [
      'start=invalid&before=-1&beforeKey=key&limit=1',
      'Date bounds must be non-negative timestamps, with start before end.',
    ],
    ['before=-1&beforeKey=key&limit=1', 'A valid query-log cursor and page size are required.'],
  ]) {
    const rejected = await fetch(`${baseUrl}/api/query-log/home-dns?${query}`, { headers: readHeaders })
    assert.equal(rejected.status, 400)
    assert.deepEqual(await rejected.json(), { error })
  }

  queryLogUnavailable = true
  await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    body: JSON.stringify(upstreamConfig),
  })
  let offlineQueryLogResult
  for (let attempt = 0; attempt < livePollWaitAttempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    const offlineQueryLog = await fetch(`${baseUrl}/api/query-log/home-dns`, { headers: readHeaders })
    offlineQueryLogResult = await offlineQueryLog.json()
    if (offlineQueryLogResult.status === 'offline') break
  }
  assert.equal(offlineQueryLogResult.status, 'offline')
  assert.equal(offlineQueryLogResult.error, 'AdGuard Home returned HTTP 503.')
  assert.equal(offlineQueryLogResult.entries.length, 2)
  assert.equal(offlineQueryLogResult.total, 2)
  assert.equal(offlineQueryLogResult.timings, undefined)
  const offlineDashboard = await readDashboardResponse(await fetch(`${baseUrl}/api/dashboard`, { headers: readHeaders }))
  assert.equal(offlineDashboard.servers[0].status, 'offline')
  assert.equal(offlineDashboard.totals.requestCount, 2)
  const offlinePage = await fetch(`${baseUrl}/api/query-log/home-dns?limit=1`, { headers: readHeaders })
  const offlinePageResult = await offlinePage.json()
  assert.equal(offlinePageResult.entries.length, 1)
  assert.equal(offlinePageResult.total, 2)
  const offlineDates = await fetch(`${baseUrl}/api/query-log/home-dns?${dateRangeQuery}&limit=1`, {
    headers: readHeaders,
  })
  const offlineDatesResult = await offlineDates.json()
  assert.equal(offlineDatesResult.status, 'offline')
  assert.equal(offlineDatesResult.total, 1)
  assert.equal(offlineDatesResult.entries[0].question.name, 'example.org')
  const offlineIncremental = await fetch(
    `${baseUrl}/api/query-log/home-dns?${dateRangeQuery}&since=${firstQueryTime}&limit=1`,
    { headers: readHeaders },
  )
  const offlineIncrementalResult = await offlineIncremental.json()
  assert.equal(offlineIncrementalResult.status, 'offline')
  assert.equal(offlineIncrementalResult.incremental, true)
  assert.equal(offlineIncrementalResult.total, 1)
  assert.equal(offlineIncrementalResult.entries[0].question.name, 'example.org')
  assert.equal(offlineIncrementalResult.paged, undefined)

  assert.equal((await fetch(`${baseUrl}/api/filtering/status`, { method: 'POST' })).status, 401)
  const blockedCrossSiteStatus = await fetch(`${baseUrl}/api/filtering/status`, {
    method: 'POST',
    headers: { Cookie: sessionCookie, 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
    body: JSON.stringify({ domains: ['example.org'] }),
  })
  assert.equal(blockedCrossSiteStatus.status, 403)
  const filtering = await fetch(`${baseUrl}/api/filtering/status`, {
    method: 'POST',
    headers: { ...readHeaders, 'Content-Type': 'application/json', 'X-Manager-Request': '1' },
    body: JSON.stringify({ domains: ['example.org'], clients: ['192.0.2.1'] }),
  })
  assert.equal(filtering.status, 200)
  const filteringResult = await filtering.json()
  assert.equal(filteringResult.domains[0].state, 'blocked')
  assert.equal(filteringResult.clients[0].state, 'allowed')

  const actionHeaders = {
    'Content-Type': 'application/json',
    Cookie: sessionCookie,
    'X-Manager-Request': '1',
  }
  const blockedCrossSiteAction = await fetch(`${baseUrl}/api/filtering/action`, {
    method: 'POST',
    headers: { Cookie: sessionCookie, 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
    body: JSON.stringify({ action: 'block-domain', value: 'evil.example' }),
  })
  assert.equal(blockedCrossSiteAction.status, 403)
  assert.deepEqual(filteringRules, [])
  const domainAction = await fetch(`${baseUrl}/api/filtering/action`, {
    method: 'POST',
    headers: actionHeaders,
    body: JSON.stringify({ action: 'block-domain', value: 'example.org' }),
  })
  assert.equal(domainAction.status, 200)
  assert.deepEqual(filteringRules, ['||example.org^'])

  const clientAction = await fetch(`${baseUrl}/api/filtering/action`, {
    method: 'POST',
    headers: actionHeaders,
    body: JSON.stringify({ action: 'block-client', value: '192.0.2.1' }),
  })
  assert.equal(clientAction.status, 200)
  assert.deepEqual(accessList.disallowed_clients, ['192.0.2.1'])

  const blockedCrossSitePrune = await fetch(`${baseUrl}/api/query-log/prune`, {
    method: 'POST',
    headers: { Cookie: sessionCookie, Origin: 'https://evil.example' },
  })
  assert.equal(blockedCrossSitePrune.status, 403)
  const logDatabase = new Database(process.env.QUERY_LOG_DB_FILE)
  t.after(() => logDatabase.close())
  const expiredAt = Date.now() - 2 * 24 * 60 * 60 * 1_000
  logDatabase.query(`
    WITH RECURSIVE records(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM records WHERE n < 6000
    )
    INSERT INTO query_logs (server_id, record_key, queried_at, entry_json)
    SELECT 'prune-test', 'expired-' || n, ?, '{}' FROM records
    UNION ALL SELECT 'prune-test', 'retained', ?, '{}'
  `).run(expiredAt, Date.now())
  const pruneHeaders = { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` }
  const streamedPrune = await fetch(`${baseUrl}/api/query-log/prune`, {
    method: 'POST',
    headers: { ...pruneHeaders, Accept: 'application/x-ndjson' },
  })
  assert.equal(streamedPrune.status, 200)
  assert.match(streamedPrune.headers.get('content-type'), /application\/x-ndjson/)
  assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200)
  const pruneEvents = (await streamedPrune.text()).trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(
    pruneEvents.slice(0, -1).map((event) => event.percent),
    [0, 10, 20, 30, 40, 50, 60, 70, 80, 90],
  )
  assert.deepEqual(pruneEvents.at(-1), { type: 'complete', result: { deleted: 6000, retention_days: 1 } })
  assert.deepEqual(
    logDatabase.query("SELECT record_key FROM query_logs WHERE server_id = 'prune-test'").all(),
    [{ record_key: 'retained' }],
  )
  const prune = await fetch(`${baseUrl}/api/query-log/prune`, {
    method: 'POST',
    headers: pruneHeaders,
  })
  assert.equal(prune.status, 200)
  assert.deepEqual(await prune.json(), { deleted: 0, retention_days: 1 })

  const malformed = await fetch(`${baseUrl}/api/filtering/status`, {
    method: 'POST',
    headers: { ...readHeaders, 'X-Manager-Request': '1' },
    body: '{',
  })
  assert.equal(malformed.status, 400)
  const invalidAction = await fetch(`${baseUrl}/api/filtering/action`, {
    method: 'POST',
    headers: actionHeaders,
    body: JSON.stringify({ action: 'invalid', value: 'example.org' }),
  })
  assert.equal(invalidAction.status, 400)
  assert.equal((await fetch(`${baseUrl}/api/missing`)).status, 404)
  const unmarkedDelete = await fetch(`${baseUrl}/api/session`, {
    method: 'DELETE',
    headers: { ...sessionHeaders, Origin: 'https://evil.example' },
  })
  assert.equal(unmarkedDelete.status, 403)
  assert.equal((await fetch(`${baseUrl}/api/session`, { headers: sessionHeaders })).status, 200)
  const deletedSession = await fetch(`${baseUrl}/api/session`, {
    method: 'DELETE',
    headers: { ...sessionHeaders, 'X-Manager-Request': '1' },
  })
  assert.equal(deletedSession.status, 200)
  assert.match(deletedSession.headers.get('set-cookie'), /Max-Age=0/)
  assert.equal((await fetch(`${baseUrl}/api/session`, { headers: sessionHeaders })).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/config`, { headers: sessionHeaders })).status, 401)
  assert.equal((await fetch(`${baseUrl}/api/dashboard`, { headers: sessionHeaders })).status, 401)

  queryEntries = Array.from({ length: 205 }, (_, index) => ({
    time: new Date(Date.now() - index * 10).toISOString(),
    question: { name: `entry-${index}.example.org`, type: 'A' },
    reason: 'NotFilteredWhiteList',
    client: '192.0.2.1',
  }))
  queryLogUnavailable = false
  queryLogCursors.length = 0
  const recollect = await fetch(`${baseUrl}/api/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    body: JSON.stringify(upstreamConfig),
  })
  assert.equal(recollect.status, 200)
  let collectedTotal = 0
  for (let attempt = 0; attempt < catchupWaitAttempts && collectedTotal < 205; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    const result = await fetch(`${baseUrl}/api/query-log/home-dns?start=${Date.now() - 24 * 60 * 60 * 1_000}`, {
      headers: { Authorization: `Bearer ${process.env.CONFIG_WRITE_TOKEN}` },
    })
    collectedTotal = (await result.json()).total
  }
  assert.ok(collectedTotal >= 205)
  assert.ok(queryLogCursors.some((cursor) => cursor !== null))
})
