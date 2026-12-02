import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { QueryLogStore } from '../server/query-log-store.ts'
import { queryLogDateRange, queryLogQuickDates } from '../src/queryLogs.ts'

const temporaryRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()

test('quick date ranges include today and cross month, year, and leap-day boundaries', () => {
  const now = new Date(2026, 0, 2, 12)
  for (const [days, from] of [
    [3, '2025-12-31'],
    [7, '2025-12-27'],
    [30, '2025-12-04'],
  ]) {
    assert.deepEqual(queryLogQuickDates(days, now), { from, through: '2026-01-02' })
  }
  assert.deepEqual(queryLogQuickDates(3, new Date(2024, 2, 1, 12)), { from: '2024-02-28', through: '2024-03-01' })
  assert.equal(now.getTime(), new Date(2026, 0, 2, 12).getTime())
})

test('date filters use inclusive local days and support either open bound', () => {
  const start = new Date(2026, 9, 6).getTime()
  const end = new Date(2026, 9, 7).getTime()
  assert.deepEqual(queryLogDateRange('2026-10-06', '2026-10-06'), { start, end })
  assert.deepEqual(queryLogDateRange('2026-10-06', ''), { start, end: undefined })
  assert.deepEqual(queryLogDateRange('', '2026-10-06'), { start: undefined, end })
  assert.equal(queryLogDateRange('', ''), undefined)
  assert.throws(() => queryLogDateRange('2026-10-07', '2026-10-06'), /From date/)
  for (const value of ['invalid', '2026-02-30', '2026-13-01', '1969-01-01']) {
    assert.throws(() => queryLogDateRange(value, ''), /valid date/)
    assert.throws(() => queryLogDateRange('', value), /valid date/)
  }
})

test('date filters include whole daylight saving days, not fixed 24-hour intervals', () => {
  const moduleUrl = new URL('../src/queryLogs.ts', import.meta.url).href
  const script = `
    const { queryLogDateRange, queryLogQuickDates } = await import(${JSON.stringify(moduleUrl)});
    const spring = queryLogDateRange('2026-03-08', '2026-03-08');
    const fall = queryLogDateRange('2026-11-01', '2026-11-01');
    const quick = queryLogQuickDates(3, new Date(2026, 2, 9, 12));
    const quickRange = queryLogDateRange(quick.from, quick.through);
    console.log(JSON.stringify([spring.end - spring.start, fall.end - fall.start, quickRange.end - quickRange.start]));
  `
  const result = spawnSync(process.execPath, ['--eval', script], {
    env: { ...process.env, TZ: 'America/New_York' },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [23 * 60 * 60 * 1_000, 25 * 60 * 60 * 1_000, 71 * 60 * 60 * 1_000])
})

test('date-filtered storage paginates retained records with stable totals and equal timestamps', async (t) => {
  const directory = await mkdtemp(join(temporaryRoot, 'adg-date-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = await QueryLogStore.open(join(directory, 'logs.sqlite'))
  const start = Date.now() - 60_000
  const end = start + 10_000
  const entry = (name, time) => ({ time, question: { name, type: 'A' }, client: '192.0.2.1' })
  await store.store(
    'one',
    [
      entry('before', start - 1),
      entry('start', start),
      entry('same-time-one', start + 5_000),
      entry('same-time-two', start + 5_000),
      entry('last', end - 1),
      entry('end', end),
    ],
    30,
  )
  await store.store('two', [entry('other-server', start)], 30)
  const range = { start, end }
  assert.equal(store.count('one'), 6)
  assert.equal(store.count('one', range), 4)
  const names = []
  let cursor
  do {
    const page = store.loadPage('one', 1, cursor, range)
    assert.equal(page.total, 4)
    names.push(...page.entries.map((record) => record.question.name))
    cursor = page.nextCursor
  } while (cursor)
  assert.equal(names.length, 4)
  assert.equal(new Set(names).size, 4)
  assert.equal(names[0], 'last')
  assert.equal(names.at(-1), 'start')
  assert.equal(store.load('one', start + 5_000, range).length, 3)
  assert.equal(store.loadPage('one', 500, undefined, { start: end + 1 }).total, 0)
})
