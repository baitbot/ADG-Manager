import assert from 'node:assert/strict'
import test from 'node:test'
import { QueryLogStore } from '../server/query-log-store.ts'
import { dashboardSummaries, summarizeDashboard } from '../server/dashboard-summary.ts'

const end = Date.parse('2026-10-15T12:34:56.000Z')
const range = { start: end - 24 * 60 * 60 * 1_000, end }
const record = (time, fields = {}) => ({ time: new Date(time).toISOString(), ...fields })

test('progressive aggregation reads one server at a time and preserves each cumulative snapshot', () => {
  const visited = []
  function* records(id, count) {
    visited.push(id)
    for (let index = 0; index < count; index += 1) yield record(end - 1, { question: { name: `${id}.example` } })
  }
  const summaries = dashboardSummaries([
    { id: 'dns', entries: records('dns', 1) },
    { id: 'backup', entries: records('backup', 2) },
    { id: 'cancelled', entries: records('cancelled', 3) },
  ], range)
  assert.deepEqual(visited, [])
  const first = summaries.next().value
  assert.deepEqual(visited, ['dns'])
  assert.equal(first.totals.requestCount, 1)
  const second = summaries.next().value
  assert.deepEqual(visited, ['dns', 'backup'])
  assert.equal(second.totals.requestCount, 3)
  assert.equal(first.totals.requestCount, 1)
  summaries.return()
  assert.deepEqual(visited, ['dns', 'backup'])
})

test('dashboard summaries preserve exact counts, rankings and latency units within the rolling day', () => {
  const result = summarizeDashboard([
    { id: 'dns', entries: [
      record(range.start - 1, { question: { name: 'old.example' } }),
      record(range.start, { question: { name: 'a.example.' }, reason: 'FilteredBlackList', elapsedMs: 2, client: ' 192.0.2.1 ', upstream: '1.1.1.1' }),
      record(end - 10_000, { question: { name: 'b.example.' }, reason: 'RewriteRule', elapsed: '500us', upstream: ['a', 2, 'b'] }),
      record(end, { question: { name: 'future.example' } }),
      record(end + 1, { question: { name: 'future.example' } }),
    ] },
    { id: 'backup', entries: [
      record(end - 20_000, { question: { host: 'a.example.' }, reason: 'NotFilteredWhiteList', elapsed: '1 s', client: '192.0.2.1', upstream: { address: '1.1.1.1' } }),
      record(end - 30_000, { question: { name: 'a.example.' }, reason: 'safe_browsing', elapsedMs: 'invalid', client: '2001:db8::1' }),
    ] },
  ], range)
  assert.deepEqual(result.totals, {
    requestCount: 4,
    blockedCount: 2,
    latencyCount: 3,
    latencyTotal: 1002.5,
    topDomains: [{ value: 'a.example', count: 3 }, { value: 'b.example', count: 1 }],
    topClientIps: [{ value: '192.0.2.1', count: 2 }, { value: '2001:db8::1', count: 1 }],
    topUpstreams: [{ value: '1.1.1.1', count: 2 }, { value: 'a, b', count: 1 }],
    topBlockedDomains: [{ value: 'a.example', count: 2 }],
    topBlockedClientIps: [{ value: '192.0.2.1', count: 1 }, { value: '2001:db8::1', count: 1 }],
    topAllowedDomains: [{ value: 'a.example', count: 1 }],
    topAllowedClientIps: [{ value: '192.0.2.1', count: 1 }],
  })
  assert.equal(result.servers[0].metrics.requestCount, 2)
  assert.equal(result.servers[0].metrics.blockedCount, 1)
  assert.equal(result.servers[1].metrics.topDomain, 'a.example.')
  assert.equal(result.servers[0].metrics.minuteCounts.reduce((sum, [, count]) => sum + count, 0), 2)
})

test('global rankings include values that are not in an individual server top five', () => {
  const sources = ['dns', 'backup'].map((id) => ({
    id,
    entries: [
      ...Array.from({ length: 10 }, (_, index) => record(end - index - 1, { question: { name: 'shared.example' }, reason: 'NotFilteredNotFound' })),
      ...Array.from({ length: 5 }, (_, index) => Array.from({ length: 11 }, (_, item) => record(end - item - 1, { question: { name: `${id}-${index}.example` }, reason: 'NotFilteredNotFound' }))).flat(),
    ],
  }))
  const { totals } = summarizeDashboard(sources, range)
  assert.deepEqual(totals.topDomains[0], { value: 'shared.example', count: 20 })
  assert.deepEqual(totals.topAllowedDomains, totals.topDomains)
  assert.equal(totals.topAllowedDomains.length, 5)
})

test('dashboard storage streams retained rows into a bounded response without returning raw logs', async () => {
  const store = await QueryLogStore.open(':memory:')
  const now = Date.now()
  const entries = Array.from({ length: 100_000 }, (_, index) => record(now - index * 500 - 1, {
    question: { name: `host-${index % 1_000}.example`, type: 'A' },
    reason: index % 5 === 0 ? 'FilteredBlackList' : 'NotFilteredNotFound',
    elapsedMs: 2,
    answers: [{ value: '192.0.2.1', type: 'A', ttl: 300 }],
  }))
  await store.ingest('dns', entries, 30)
  await store.ingest('disabled', entries.slice(0, 5), 30)
  store.load = () => { throw new Error('Dashboard must not materialize full query logs') }
  const summary = store.dashboard(['dns'], { start: now - 24 * 60 * 60 * 1_000, end: now })
  assert.equal(summary.servers.length, 1)
  assert.equal(summary.totals.requestCount, 100_000)
  assert.equal(summary.totals.blockedCount, 20_000)
  assert.equal(summary.totals.latencyTotal, 200_000)
  assert.ok(summary.servers[0].metrics.minuteCounts.length <= 1441)
  const json = JSON.stringify(summary)
  assert.ok(json.length < 50_000, `Summary was ${json.length} bytes`)
  assert.doesNotMatch(json, /"entries"|"answers"/)
})
