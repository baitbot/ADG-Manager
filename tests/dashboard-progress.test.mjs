import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import { fetchDashboardSummary } from '../src/api/queryLogs.ts'
import { ServerDashboard } from '../src/pages/ServerDashboard.tsx'
import { dashboardEvents } from './dashboard-fixture.mjs'

const encoder = new TextEncoder()
const encode = (event) => encoder.encode(`${JSON.stringify(event)}\n`)
const end = Date.now()
const sources = [
  { id: 'dns', name: 'São DNS', status: 'online', entries: [{ time: end - 1_000, question: { name: 'first.example' }, elapsedMs: 1 }] },
  { id: 'backup', name: 'Backup', status: 'online', entries: [
    { time: end - 2_000, question: { name: 'second.example' }, elapsedMs: 2 },
    { time: end - 3_000, question: { name: 'second.example' }, elapsedMs: 3 },
  ] },
]

function controlledResponse() {
  let controller
  let cancelled = false
  const response = new Response(new ReadableStream({
    start(next) { controller = next },
    cancel() { cancelled = true },
  }), { headers: { 'Content-Type': 'application/x-ndjson' } })
  return { response, send: (event) => controller.enqueue(encode(event)), close: () => controller.close(), isCancelled: () => cancelled }
}

test('dashboard renders statuses and each server progressively, preserves refresh data, and clears on disconnect', async () => {
  const browser = new Window({ url: 'http://localhost' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'SVGElement', 'IS_REACT_ACT_ENVIRONMENT']
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    window: browser, document: browser.document, navigator: browser.navigator,
    HTMLElement: browser.HTMLElement, Element: browser.Element, SVGElement: browser.SVGElement, IS_REACT_ACT_ENVIRONMENT: true,
  })
  const originalFetch = globalThis.fetch
  const reads = []
  globalThis.fetch = async (url) => {
    assert.equal(url, '/api/dashboard')
    const read = controlledResponse()
    reads.push(read)
    return read.response
  }
  const config = { schema_version: 1, query_log_retention_days: 30, servers: sources.map(({ id, name }) => ({ id, name, enabled: true })) }
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const render = async (hasManagerSession = true) => act(async () => {
    root.render(React.createElement(ServerDashboard, { config, status: 'ready', hasManagerSession, error: '', onOpenSettings() {} }))
    await flush()
  })
  const send = async (read, event) => act(async () => { read.send(event); await flush() })
  const requestsValue = () => [...host.querySelectorAll('.server-stat-card')].find((card) => card.textContent.includes('REQUESTS · 24H')).querySelector('strong').textContent
  try {
    await render()
    assert.equal(host.querySelectorAll('.server-overview-card').length, 2)
    assert.equal(host.querySelector('.dashboard-skeleton'), null)
    assert.equal(host.querySelectorAll('.server-card-metrics[aria-busy="true"]').length, 2)
    assert.match(host.textContent, /0 of 2 servers loaded/)
    const events = dashboardEvents(sources, end)
    await send(reads[0], events[0])
    assert.equal(host.querySelectorAll('.health-online').length, 2)
    assert.equal(host.querySelectorAll('.server-card-metrics[aria-busy="true"]').length, 2)

    await send(reads[0], events[1])
    assert.equal(requestsValue(), '1')
    assert.match(host.textContent, /1 of 2 servers loaded/)
    assert.match(host.textContent, /first\.example/)
    assert.equal(host.querySelectorAll('.server-card-metrics[aria-busy="true"]').length, 1)
    assert.ok(host.querySelector('.chart-point[data-server-id="dns"]'))
    assert.equal(host.querySelector('.chart-point[data-server-id="backup"]'), null)
    await send(reads[0], events[2])
    await act(async () => { reads[0].send(events[3]); reads[0].close(); await flush() })
    assert.equal(requestsValue(), '3')
    assert.equal(host.querySelector('.server-card-metrics[aria-busy="true"]'), null)
    assert.equal(host.querySelector('.dashboard-load-progress'), null)

    await act(async () => { host.querySelector('.dashboard-heading-status button').click(); await flush() })
    const refreshed = dashboardEvents([
      { ...sources[0], entries: Array.from({ length: 5 }, () => sources[0].entries[0]) },
      { ...sources[1], entries: Array.from({ length: 4 }, () => sources[1].entries[0]) },
    ], end)
    await send(reads[1], refreshed[0])
    await send(reads[1], refreshed[1])
    assert.equal(requestsValue(), '3', 'A partial refresh must not replace complete cached totals')
    assert.match(host.textContent, /second\.example/)
    assert.equal(host.querySelector('.server-card-metrics[aria-busy="true"]'), null)
    await act(async () => { reads[1].send(refreshed[2]); reads[1].send(refreshed[3]); reads[1].close(); await flush() })
    assert.equal(requestsValue(), '9')

    await act(async () => { host.querySelector('.dashboard-heading-status button').click(); await flush() })
    await send(reads[2], events[0])
    await render(false)
    assert.equal(reads[2].isCancelled(), true)
    assert.doesNotMatch(host.textContent, /first\.example|second\.example/)
    assert.equal(host.querySelector('.health-online'), null)
  } finally {
    await act(async () => root.unmount())
    await browser.happyDOM.close()
    globalThis.fetch = originalFetch
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('dashboard stream decoding handles split UTF-8 and multiple updates in one chunk', async () => {
  const originalFetch = globalThis.fetch
  const bytes = encoder.encode(dashboardEvents(sources, end).map((event) => JSON.stringify(event)).join('\n'))
  const split = bytes.indexOf(0xc3) + 1
  const chunks = [bytes.slice(0, split), bytes.slice(split, split + 10), bytes.slice(split + 10)]
  globalThis.fetch = async () => new Response(new ReadableStream({ pull(controller) {
    if (chunks.length) controller.enqueue(chunks.shift())
    else controller.close()
  } }), { headers: { 'Content-Type': 'application/x-ndjson' } })
  try {
    const progress = []
    const result = await fetchDashboardSummary(undefined, (snapshot) => progress.push(snapshot))
    assert.deepEqual(progress.map((snapshot) => snapshot.servers.length), [0, 1, 2])
    assert.deepEqual(progress.map((snapshot) => snapshot.totals.requestCount), [0, 1, 3])
    assert.equal(result.servers[0].name, 'São DNS')
    assert.equal(result.totals.requestCount, 3)
  } finally { globalThis.fetch = originalFetch }
})

test('a truncated dashboard stream reports incomplete data instead of completing partial totals', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(dashboardEvents(sources, end).slice(0, 2).map((event) => JSON.stringify(event)).join('\n'), {
    headers: { 'Content-Type': 'application/x-ndjson' },
  })
  try {
    const progress = []
    const result = await fetchDashboardSummary(undefined, (snapshot) => progress.push(snapshot))
    assert.match(result.error, /incomplete/)
    assert.equal(result.accessDenied, false)
    assert.equal(progress.at(-1).totals.requestCount, 1)
    assert.equal('status' in result, false)
  } finally { globalThis.fetch = originalFetch }
})

test('native HTTP delivers status and server progress before the response finishes', async () => {
  const originalFetch = globalThis.fetch
  const read = controlledResponse()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => read.response })
  const abort = new AbortController()
  const events = dashboardEvents(sources, end)
  let statusArrived
  let serverArrived
  const status = new Promise((resolve) => { statusArrived = resolve })
  const firstServer = new Promise((resolve) => { serverArrived = resolve })
  globalThis.fetch = (path, init) => originalFetch(`http://127.0.0.1:${server.port}${path}`, init)
  try {
    const pending = fetchDashboardSummary(AbortSignal.any([abort.signal, AbortSignal.timeout(2_000)]), (snapshot) => {
      if (!snapshot.servers.length) statusArrived(snapshot)
      if (snapshot.servers.length === 1) serverArrived(snapshot)
    })
    const endedEarly = pending.then(() => { throw new Error('HTTP response ended before the expected progress update') })
    read.send(events[0])
    assert.equal((await Promise.race([status, endedEarly])).servers.length, 0)
    read.send(events[1])
    assert.equal((await Promise.race([firstServer, endedEarly])).totals.requestCount, 1)
    read.send(events[2])
    read.send(events[3])
    read.close()
    assert.equal((await pending).totals.requestCount, 3)
  } finally {
    abort.abort()
    globalThis.fetch = originalFetch
    server.stop(true)
  }
})

test('dashboard cancellation interrupts a pending stream read', async () => {
  const originalFetch = globalThis.fetch
  const read = controlledResponse()
  const abort = new AbortController()
  globalThis.fetch = async () => read.response
  try {
    const result = fetchDashboardSummary(abort.signal, () => abort.abort())
    read.send(dashboardEvents(sources, end)[0])
    const failed = await result
    assert.equal(failed.accessDenied, false)
    assert.ok(failed.error)
    assert.equal(read.isCancelled(), true)
  } finally { globalThis.fetch = originalFetch }
})

test('dashboard stream progress resets the idle deadline and a stalled read times out', async () => {
  const originalFetch = globalThis.fetch
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const deadlines = new Map()
  let nextId = 0
  let resets = 0
  const read = controlledResponse()
  globalThis.fetch = async () => read.response
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 8_000) return originalSetTimeout(callback, delay, ...args)
    const id = ++nextId
    deadlines.set(id, callback)
    resets += 1
    return id
  }
  globalThis.clearTimeout = (id) => {
    if (!deadlines.delete(id)) originalClearTimeout(id)
  }
  try {
    const first = dashboardEvents(sources, end)[0]
    const pending = fetchDashboardSummary(undefined, () => {
      assert.ok(resets >= 2, 'An arriving chunk should renew the deadline')
      assert.equal(deadlines.size, 1)
      deadlines.values().next().value()
    })
    read.send(first)
    const result = await pending
    assert.match(result.error, /timed out/)
    assert.equal(read.isCancelled(), true)
    assert.equal(deadlines.size, 0)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
})
