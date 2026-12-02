import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import { fetchDashboardSummary, fetchOlderQueryLogPage, fetchQueryLogServer } from '../src/api/queryLogs.ts'
import { dashboardResponse } from './dashboard-fixture.mjs'
import { formatPerformanceDuration } from '../src/models/performance.ts'
import { PerformanceMetricsContext, usePerformanceMetricsController } from '../src/controllers/usePerformanceMetrics.ts'
import { useServerDashboardController } from '../src/controllers/useServerDashboardController.ts'
import { useQueryLogController } from '../src/controllers/useQueryLogController.ts'

test('performance durations use milliseconds or seconds and do not fabricate missing values', () => {
  assert.equal(formatPerformanceDuration(0), '0.00 ms')
  assert.equal(formatPerformanceDuration(0.125), '0.13 ms')
  assert.equal(formatPerformanceDuration(42.5), '42.50 ms')
  assert.equal(formatPerformanceDuration(1250), '1.25 s')
  for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1])
    assert.equal(formatPerformanceDuration(value), '—')
})

test('all query-log requests measure through JSON parsing and preserve collection timings', async () => {
  const originalFetch = globalThis.fetch
  const collection = { dnsFetchMs: 150, databaseWriteMs: 2 }
  let unavailable = false
  globalThis.fetch = async () => {
    if (unavailable) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    // Header arrival alone must not finish the frontend timing.
    return {
      ok: true,
      async json() {
        await Bun.sleep(20)
        return { id: 'dns', name: 'DNS', status: 'online', entries: [], timings: collection }
      },
    }
  }
  try {
    const server = { id: 'dns', name: 'DNS' }
    for (const load of [
      () => fetchQueryLogServer(server),
      () => fetchOlderQueryLogPage(server, { timestamp: 1, key: 'cursor' }, 100),
    ]) {
      const result = await load()
      assert.ok(result.frontendRequestMs >= 15)
      assert.deepEqual(result.timings, collection)
      unavailable = true
      const failed = await load()
      assert.equal(failed.frontendRequestMs, undefined)
      assert.equal(failed.timings, undefined)
      assert.equal(failed.status, 'offline')
      assert.equal(failed.accessDenied, true)
      assert.equal(failed.readFailed, false)
      if (failed.paged) assert.equal(failed.nextCursor, null)
      unavailable = false
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('dashboard reads a timed summary instead of full query logs', async () => {
  const originalFetch = globalThis.fetch
  let requestedUrl
  globalThis.fetch = async (url) => {
    requestedUrl = url
    const bytes = new Uint8Array(await dashboardResponse([{ id: 'dns', status: 'online', timings: { dnsFetchMs: 2, databaseWriteMs: 1 } }]).arrayBuffer())
    return new Response(new ReadableStream({ async start(controller) {
      await Bun.sleep(20)
      controller.enqueue(bytes)
      controller.close()
    } }), { headers: { 'Content-Type': 'application/x-ndjson' } })
  }
  try {
    const result = await fetchDashboardSummary()
    assert.equal(requestedUrl, '/api/dashboard')
    assert.ok(result.frontendRequestMs >= 15)
    assert.deepEqual(result.servers[0].timings, { dnsFetchMs: 2, databaseWriteMs: 1 })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('timed requests retain caller cancellation, timeouts, and transport-failure classification', async () => {
  const originalFetch = globalThis.fetch
  const originalTimeout = AbortSignal.timeout
  const cursor = { timestamp: 1, key: 'cursor' }
  const server = { id: 'dns', name: 'DNS' }
  let timeoutCalls = 0
  AbortSignal.timeout = (delay) => {
    assert.equal(delay, 8_000)
    timeoutCalls += 1
    return originalTimeout(delay)
  }
  try {
    for (const load of [
      (signal) => fetchQueryLogServer(server, undefined, undefined, undefined, signal),
      (signal) => fetchOlderQueryLogPage(server, cursor, 100, undefined, signal),
    ]) {
      const abort = new AbortController()
      globalThis.fetch = async (_url, init) => {
        assert.equal(init.cache, 'no-store')
        assert.ok(init.signal)
        abort.abort()
        assert.equal(init.signal.aborted, true)
        init.signal.throwIfAborted()
      }
      const failed = await load(abort.signal)
      assert.equal(failed.readFailed, true)
      assert.equal(failed.accessDenied, undefined)
      assert.equal(failed.frontendRequestMs, undefined)
      if (failed.paged) assert.deepEqual(failed.nextCursor, cursor)

      globalThis.fetch = async () => Response.json({ error: 'Forbidden' }, { status: 403 })
      const denied = await load()
      assert.equal(denied.accessDenied, true)
      assert.equal(denied.readFailed, false)
      if (denied.paged) assert.equal(denied.nextCursor, null)
    }
    const abort = new AbortController()
    globalThis.fetch = async (_url, init) => {
      abort.abort()
      assert.equal(init.signal.aborted, true)
      init.signal.throwIfAborted()
    }
    const failedDashboard = await fetchDashboardSummary(abort.signal)
    assert.equal(failedDashboard.accessDenied, false)
    assert.equal('status' in failedDashboard, false)
    globalThis.fetch = async () => Response.json({ error: 'Forbidden' }, { status: 403 })
    assert.equal((await fetchDashboardSummary()).accessDenied, true)
    assert.equal(timeoutCalls, 4)
  } finally {
    globalThis.fetch = originalFetch
    AbortSignal.timeout = originalTimeout
  }
})

const initialOptions = {
  config: {
    schema_version: 1,
    query_log_retention_days: 30,
    servers: [{ id: 'dns', name: 'DNS', url: 'http://dns.example', enabled: true }],
  },
  status: 'ready',
  hasManagerSession: true,
}
const sample = (milliseconds) => ({
  id: 'dns', name: 'DNS', status: 'online', checkedAt: new Date().toISOString(), entries: [], total: 0,
  timings: { dnsFetchMs: milliseconds, databaseWriteMs: milliseconds },
})
const datedSample = (milliseconds, checkedAt, frontendRequestMs) => ({
  ...sample(milliseconds), checkedAt, frontendRequestMs,
})
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

async function exerciseMetrics(useDataController, exercise) {
  const browser = new Window({ url: 'http://localhost' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'IS_REACT_ACT_ENVIRONMENT']
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    window: browser, document: browser.document, navigator: browser.navigator,
    HTMLElement: browser.HTMLElement, Element: browser.Element, IS_REACT_ACT_ENVIRONMENT: true,
  })
  let poll
  browser.setInterval = (callback) => { poll = callback; return 1 }
  browser.clearInterval = () => { poll = undefined }
  const originalFetch = globalThis.fetch
  let response = () => Response.json(sample(1))
  globalThis.fetch = async (url, init) => {
    const result = await response(url, init)
    return url === '/api/dashboard' && result.ok
      ? dashboardResponse([await result.json()])
      : result
  }
  let options = initialOptions
  let mounted = true
  let metrics
  function DataHarness() {
    useDataController(options)
    return null
  }
  function Harness() {
    metrics = usePerformanceMetricsController(options)
    return React.createElement(PerformanceMetricsContext.Provider, { value: metrics.reporter },
      mounted ? React.createElement(DataHarness) : null)
  }
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  const render = async (nextOptions = options, nextMounted = mounted) => {
    options = nextOptions
    mounted = nextMounted
    await act(async () => {
      root.render(React.createElement(Harness))
      await flush()
      await flush()
    })
  }
  try {
    await render()
    assert.equal(metrics.samples[0].timings.databaseWriteMs, 1)
    await exercise({
      getMetrics: () => metrics,
      render,
      setResponse: (next) => { response = next },
      poll: async () => act(async () => { poll(); await flush(); await flush() }),
    })
  } finally {
    await act(async () => root.unmount())
    await browser.happyDOM.close()
    globalThis.fetch = originalFetch
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}

for (const [name, useDataController] of [
  ['dashboard', (options) => useServerDashboardController(options)],
  ['query log', (options) => useQueryLogController(options, true)],
]) {
  test(`${name} retains newest collection timings when an older page finishes later`, async () => {
    await exerciseMetrics(useDataController, async ({ getMetrics }) => {
      const reporter = getMetrics().reporter
      const latestCheckedAt = new Date(Date.now() + 1_000).toISOString()
      const olderCheckedAt = new Date(Date.now() - 1_000).toISOString()
      await act(async () => {
        reporter.report([datedSample(20, latestCheckedAt, 10)])
        reporter.report([datedSample(5, olderCheckedAt, 25)])
        await flush()
      })
      const [latest] = getMetrics().samples
      assert.equal(latest.checkedAt, latestCheckedAt)
      assert.equal(latest.timings.databaseWriteMs, 20)
      assert.equal(latest.timings.dnsFetchMs, 20)
      assert.equal(latest.frontendRequestMs, 25)
    })
  })

  test(`${name} cannot republish metrics after disconnect or reconnect`, async () => {
    await exerciseMetrics(useDataController, async ({ getMetrics, render, setResponse, poll }) => {
      const obsoleteReporter = getMetrics().reporter
      let release
      let pendingSignal
      setResponse((_url, init) => {
        pendingSignal = init.signal
        return new Promise((resolve) => { release = resolve })
      })
      await poll()
      await render({ ...initialOptions, hasManagerSession: false })
      assert.equal(pendingSignal.aborted, true)
      assert.deepEqual(getMetrics().samples, [])
      await act(async () => {
        release(Response.json(sample(99)))
        obsoleteReporter.report([sample(99)])
        await flush()
        await flush()
      })
      assert.deepEqual(getMetrics().samples, [])
      await render(initialOptions, false)
      assert.deepEqual(getMetrics().samples, [])
      await act(async () => obsoleteReporter.report([sample(99)]))
      assert.deepEqual(getMetrics().samples, [])
    })
  })

  test(`${name} drops old-configuration and unmounted-page metrics`, async () => {
    await exerciseMetrics(useDataController, async ({ getMetrics, render, setResponse, poll }) => {
      let release
      setResponse(() => new Promise((resolve) => { release = resolve }))
      await poll()
      const obsoleteReporter = getMetrics().reporter
      setResponse(() => Response.json(sample(2)))
      const nextOptions = {
        ...initialOptions,
        config: { ...initialOptions.config, servers: [{ ...initialOptions.config.servers[0], url: 'http://new-dns.example' }] },
      }
      await render(nextOptions)
      assert.equal(getMetrics().samples[0].timings.databaseWriteMs, 2)
      await act(async () => {
        release(Response.json(sample(99)))
        obsoleteReporter.report([sample(99)])
        await flush()
        await flush()
      })
      assert.equal(getMetrics().samples[0].timings.databaseWriteMs, 2)

      setResponse(() => new Promise((resolve) => { release = resolve }))
      await poll()
      await render(nextOptions, false)
      await act(async () => {
        getMetrics().reporter.report([sample(3)])
        release(Response.json(sample(99)))
        await flush()
        await flush()
      })
      assert.equal(getMetrics().samples[0].timings.databaseWriteMs, 3)
    })
  })

  test(`${name} immediately clears metrics on authentication denial`, async () => {
    await exerciseMetrics(useDataController, async ({ getMetrics, setResponse, poll }) => {
      setResponse(() => Response.json({ error: 'Authentication required' }, { status: 401 }))
      await poll()
      assert.deepEqual(getMetrics().samples, [])
    })
  })
}
