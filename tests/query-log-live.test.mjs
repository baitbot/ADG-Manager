import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import { useQueryLogController } from '../src/controllers/useQueryLogController.ts'
import { useServerDashboardController } from '../src/controllers/useServerDashboardController.ts'
import { appendOlderQueryLogPages, mergeQueryLogSource } from '../src/models/queryLogFeed.ts'
import { QueryLogPage } from '../src/pages/QueryLogPage.tsx'
import { ServerDashboard } from '../src/pages/ServerDashboard.tsx'
import { dashboardResponse } from './dashboard-fixture.mjs'

const options = {
  config: { schema_version: 1, query_log_retention_days: 30, servers: [{ id: 'dns', name: 'DNS', enabled: true }] },
  status: 'ready',
  hasManagerSession: true,
}
const entry = { time: new Date().toISOString(), question: { name: 'example.org', type: 'A' } }
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

async function exerciseController(useController, exercise, initialResponse) {
  const browser = new Window({ url: 'http://localhost' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'IS_REACT_ACT_ENVIRONMENT']
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let poll
  browser.setInterval = (callback, delay) => {
    if (!poll || delay === 1_000) poll = callback
    return 1
  }
  browser.clearInterval = () => {
    poll = undefined
  }
  const originalFetch = globalThis.fetch
  const originalDateNow = Date.now
  let controller
  let response = initialResponse ?? ((input) =>
    Response.json({
      id: input.includes('/backup') ? 'backup' : 'dns',
      name: 'DNS',
      status: 'online',
      entries: [entry],
      total: 1,
      checkedAt: new Date().toISOString(),
      paged: true,
      nextCursor: null,
    }))
  const requests = []
  globalThis.fetch = async (input, init) => {
    if (input === '/api/filtering/status') return Response.json({ domains: [], clients: [] })
    requests.push(input)
    const result = await response(input, init)
    if (input === '/api/dashboard' && result.ok) {
      const body = await result.json()
      return dashboardResponse(Array.isArray(body) ? body : [body])
    }
    return result
  }
  function Harness() {
    controller = useController()
    return React.isValidElement(controller) ? controller : null
  }
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(React.createElement(Harness))
      await flush()
    })
    await act(async () => {
      await flush()
      await flush()
    })
    await exercise({
      getController: () => controller,
      host,
      browser,
      requests,
      setResponse: (fn) => {
        response = fn
      },
      poll: async () =>
        act(async () => {
          poll()
          await flush()
          await flush()
        }),
    })
  } finally {
    await act(async () => root.unmount())
    await browser.happyDOM.close()
    globalThis.fetch = originalFetch
    Date.now = originalDateNow
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}

test('dashboard retains statistics and last server status when a manager read fails', async () => {
  await exerciseController(
    () => useServerDashboardController(options),
    async ({ getController, setResponse, poll }) => {
      assert.equal(getController().requestCount, 1)
      const checkedAt = getController().serverRows[0].source.checkedAt
      setResponse(() => {
        throw new Error('Network unavailable')
      })
      await poll()
      assert.equal(getController().requestCount, 1)
      assert.equal(getController().serverRows[0].source.status, 'online')
      assert.equal(getController().serverRows[0].source.checkedAt, checkedAt)
      assert.match(getController().fetchError, /Network unavailable/)
      assert.match(getController().updateMessage, /cached statistics/)
      setResponse(() => Response.json({ id: 'dns', name: 'DNS', status: 'offline', entries: [], total: 0 }))
      await poll()
      assert.equal(getController().requestCount, 0)
      assert.equal(getController().serverRows[0].source.status, 'offline')
      assert.equal(getController().fetchError, '')
    },
  )
})

test('dashboard loads a compact snapshot for all servers without downloading raw logs', async () => {
  const now = Date.now()
  const dashboardOptions = {
    config: {
      schema_version: 1,
      query_log_retention_days: 30,
      servers: [
        { id: 'dns', name: 'DNS', enabled: true },
        { id: 'backup', name: 'Backup', enabled: true },
      ],
    },
    status: 'ready',
    hasManagerSession: true,
  }
  const blockedEntry = {
    time: new Date(now - 5 * 60_000).toISOString(),
    question: { name: 'blocked.example.', type: 'A' },
    reason: 'FilteredBlackList',
    elapsedMs: 10,
    client: '192.0.2.10',
    upstream: '1.1.1.1',
  }
  const oldEntry = {
    time: new Date(now - 25 * 60 * 60_000).toISOString(),
    question: { name: 'old.example', type: 'A' },
    reason: 'FilteredBlackList',
  }
  const allowedEntry = {
    ...blockedEntry,
    time: new Date(now - 20 * 60_000).toISOString(),
    reason: 'NotFilteredNotFound',
    elapsedMs: 20,
  }

  await exerciseController(
    () => useServerDashboardController(dashboardOptions),
    async ({ getController, setResponse, poll, requests }) => {
      setResponse(() => Response.json([
        { id: 'dns', name: 'DNS', status: 'online', entries: [blockedEntry, oldEntry] },
        { id: 'backup', name: 'Backup', status: 'online', entries: [allowedEntry] },
      ]))
      await poll()

      const dashboard = getController()
      assert.equal(dashboard.requestCount, 2)
      assert.equal(dashboard.blockedCount, 1)
      assert.equal(dashboard.averageLatency, 15)
      assert.deepEqual(dashboard.topDomains, [{ value: 'blocked.example', count: 2 }])
      assert.deepEqual(dashboard.series.map(({ values }) => values.reduce((sum, value) => sum + value, 0)), [1, 1])
      assert.equal(dashboard.serverRows[0].metrics.recentRequests, 1)
      assert.equal(dashboard.serverRows[0].metrics.blockedRequests, 1)
      assert.equal(dashboard.serverRows[0].metrics.topDomain, 'blocked.example.')
      assert.equal(dashboard.serverRows[1].metrics.recentRequests, 1)
      assert.equal(dashboard.serverRows[1].metrics.blockedRequests, 0)
      assert.ok(requests.every((url) => url === '/api/dashboard'))
      assert.equal('entries' in dashboard.serverRows[0].source, false)
    },
  )
})

test('dashboard labels a failed manager refresh as unknown, not an offline DNS server', async () => {
  await exerciseController(
    () => React.createElement(ServerDashboard, { ...options, error: '', onOpenSettings() {} }),
    async ({ host, setResponse, poll }) => {
      assert.ok(host.querySelector('.health-online'))
      setResponse(() => { throw new DOMException('The operation timed out', 'TimeoutError') })
      await poll()
      assert.equal(host.querySelector('.health-offline'), null)
      assert.equal(host.querySelector('.health-online'), null)
      assert.match(host.querySelector('.health-unknown').textContent, /Unknown/)
      assert.match(host.textContent, /timed out/)
      assert.match(host.textContent, /example\.org/)
      assert.equal(host.querySelector('.dashboard-skeleton'), null)
    },
  )
})

test('a failed first dashboard read settles loading without inventing an offline status', async () => {
  await exerciseController(
    () => React.createElement(ServerDashboard, { ...options, error: '', onOpenSettings() {} }),
    async ({ host }) => {
      assert.equal(host.querySelector('.dashboard-skeleton'), null)
      assert.equal(host.querySelector('.health-offline'), null)
      assert.match(host.querySelector('.health-unknown').textContent, /Unknown/)
      assert.match(host.textContent, /Network unavailable/)
    },
    () => { throw new Error('Network unavailable') },
  )
})

test('dashboard waits for an actual collection result before claiming a server is offline', async () => {
  await exerciseController(
    () => React.createElement(ServerDashboard, { ...options, error: '', onOpenSettings() {} }),
    async ({ host }) => {
      assert.match(host.querySelector('.health-checking').textContent, /Checking/)
      assert.equal(host.querySelector('.health-offline'), null)
    },
    () => Response.json([{ id: 'dns', name: 'DNS', status: 'checking' }]),
  )
})

test('cached query logs do not turn a failed collection check into an online status', async () => {
  await exerciseController(
    () => React.createElement(ServerDashboard, { ...options, error: '', onOpenSettings() {} }),
    async ({ host }) => {
      assert.match(host.querySelector('.health-offline').textContent, /Collection unavailable/)
      assert.equal(host.querySelector('.health-online'), null)
      assert.match(host.textContent, /example\.org/)
      assert.match(host.textContent, /AdGuard API unavailable/)
    },
    () => Response.json([{ id: 'dns', status: 'offline', error: 'AdGuard API unavailable', entries: [entry] }]),
  )
})

test('query log adopts a pagination cursor when backfill grows beyond the initial short page', async () => {
  await exerciseController(
    () => useQueryLogController(options, true),
    async ({ getController, requests, setResponse, poll }) => {
      const now = Date.now()
      Date.now = () => now + 61_000
      setResponse(() =>
        Response.json({
          id: 'dns',
          name: 'DNS',
          status: 'online',
          entries: [entry],
          total: 700,
          paged: true,
          nextCursor: { timestamp: Date.parse(entry.time), key: 'older' },
        }),
      )
      await poll()
      assert.equal(getController().sources[0].total, 700)
      const before = requests.length
      setResponse(() =>
        Response.json({
          id: 'dns',
          name: 'DNS',
          status: 'offline',
          entries: [{ ...entry, time: new Date(0).toISOString() }],
          total: 700,
          paged: true,
          nextCursor: null,
        }),
      )
      await act(async () => {
        await getController().loadOlderLogs()
        await flush()
      })
      assert.equal(requests.length, before + 1)
      assert.match(requests.at(-1), /beforeKey=older/)
      assert.equal(getController().sources[0].entries.length, 2)
    },
  )
})

test('query-log polling reads newly committed cached entries while upstream status is offline', async () => {
  await exerciseController(
    () => useQueryLogController(options, true),
    async ({ getController, setResponse, poll }) => {
      const newer = { ...entry, time: new Date(Date.parse(entry.time) + 1_000).toISOString() }
      setResponse(() =>
        Response.json({ id: 'dns', name: 'DNS', status: 'offline', entries: [newer], total: 2, incremental: true }),
      )
      await poll()
      assert.equal(getController().sources[0].entries.length, 2)
      assert.equal(getController().sources[0].total, 2)
      setResponse(() =>
        Response.json({ id: 'dns', name: 'DNS', status: 'offline', entries: [], total: 0, incremental: true }),
      )
      await poll()
      assert.equal(getController().sources[0].entries.length, 0)
      assert.equal(getController().sources[0].total, 0)
    },
  )
})

test('authorization failures clear displayed cached logs rather than preserving private rows', async () => {
  for (const useController of [
    () => useServerDashboardController(options),
    () => useQueryLogController(options, true),
  ]) {
    await exerciseController(useController, async ({ getController, setResponse, poll }) => {
      setResponse(() => Response.json({ error: 'Manager authentication is required.' }, { status: 401 }))
      await poll()
      const sources =
        getController().sources ??
        getController()
          .serverRows.map((row) => row.source)
          .filter(Boolean)
      assert.equal(sources.length, 0)
      assert.match(getController().fetchError, /authentication/)
    })
  }
})

test('a newer backfilled first-page boundary is rescanned instead of skipping the gap', async () => {
  await exerciseController(
    () => useQueryLogController(options, true),
    async ({ getController, requests, setResponse, poll }) => {
      const now = Date.now()
      const firstPage = (timestamp) =>
        Response.json({
          id: 'dns',
          name: 'DNS',
          status: 'online',
          entries: [entry],
          total: 900,
          paged: true,
          nextCursor: { timestamp, key: String(timestamp) },
        })
      Date.now = () => now + 61_000
      setResponse(() => firstPage(100))
      await poll()
      setResponse(() => firstPage(50))
      await act(async () => {
        await getController().loadOlderLogs()
        await flush()
      })
      assert.match(requests.at(-1), /before=100/)
      Date.now = () => now + 122_000
      setResponse(() => firstPage(150))
      await poll()
      setResponse(() => firstPage(120))
      await act(async () => {
        await getController().loadOlderLogs()
        await flush()
      })
      assert.match(requests.at(-1), /before=150/)
      Date.now = () => now + 183_000
      setResponse(() => firstPage(150))
      await poll()
      setResponse(() => firstPage(90))
      await act(async () => {
        await getController().loadOlderLogs()
        await flush()
      })
      assert.match(requests.at(-1), /before=120/)
    },
  )
})

test('partial authoritative pages remove expired retained rows without discarding valid older history', () => {
  const record = (time) => ({ ...entry, time: new Date(time).toISOString() })
  const current = [{ id: 'dns', name: 'DNS', status: 'online', entries: [record(1_000), record(2_000)], total: 1_000 }]
  const merged = mergeQueryLogSource(current, {
    id: 'dns',
    name: 'DNS',
    status: 'offline',
    entries: [record(3_000)],
    total: 900,
    paged: true,
    nextCursor: { timestamp: 3_000, key: 'older' },
    retentionStart: 1_500,
  })
  assert.equal(merged[0].entries.length, 2)
  assert.deepEqual(
    merged[0].entries.map((row) => Date.parse(row.time)),
    [2_000, 3_000],
  )
  assert.equal(merged[0].total, 900)
})

test('authorization expiry closes query details and context menus as well as clearing the table', async () => {
  await exerciseController(
    () => React.createElement(QueryLogPage, { ...options, error: '', onOpenSettings: () => {} }),
    async ({ host, browser, setResponse, poll }) => {
      browser.HTMLDialogElement.prototype.showModal = function () {
        this.open = true
      }
      browser.HTMLDialogElement.prototype.close = function () {
        this.open = false
      }
      const openMenu = async () =>
        act(async () => {
          const row = host.querySelector('.log-row')
          assert.ok(row)
          row.dispatchEvent(new browser.MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }))
          await flush()
        })
      await openMenu()
      await act(async () => {
        const button = [...browser.document.querySelectorAll('[role="menuitem"]')].find((item) =>
          item.textContent.includes('View row details'),
        )
        assert.ok(button)
        button.click()
        await flush()
      })
      assert.match(browser.document.querySelector('dialog').textContent, /example.org/)
      setResponse(() => Response.json({ error: 'Authentication required.' }, { status: 401 }))
      await poll()
      assert.equal(browser.document.querySelector('dialog'), null)
      assert.equal(host.querySelector('.log-row'), null)
      assert.doesNotMatch(browser.document.body.textContent, /example.org/)
      setResponse(() =>
        Response.json({
          id: 'dns',
          name: 'DNS',
          status: 'online',
          entries: [entry],
          total: 1,
          paged: true,
          nextCursor: null,
        }),
      )
      await poll()
      await openMenu()
      assert.ok(browser.document.querySelector('.query-row-context-menu'))
      setResponse(() => Response.json({ error: 'Authentication required.' }, { status: 403 }))
      await poll()
      assert.equal(browser.document.querySelector('.query-row-context-menu'), null)
      assert.doesNotMatch(browser.document.body.textContent, /example.org/)
    },
  )
})

test('one authorization denial immediately clears all servers even while another response is pending', async () => {
  const multi = {
    ...options,
    config: {
      ...options.config,
      servers: [...options.config.servers, { id: 'backup', name: 'Backup', enabled: true }],
    },
  }
  await exerciseController(() => useQueryLogController(multi, true), async ({ getController, setResponse, poll }) => {
      const cached = () => getController().sources
      assert.equal(cached().length, 2)
      let release
      let pendingSignal
      setResponse((url, init) => {
        if (url.includes('/dns')) return Response.json({ error: 'Authentication required.' }, { status: 401 })
        pendingSignal = init.signal
        return new Promise((resolve) => {
          release = resolve
        })
      })
      await poll()
      assert.equal(cached().length, 0)
      assert.match(getController().fetchError, /authentication/)
      assert.equal(pendingSignal.aborted, true)
      await act(async () => {
        release(Response.json({ id: 'backup', name: 'Backup', status: 'online', entries: [entry], total: 1 }))
        await flush()
        await flush()
      })
      assert.equal(cached().length, 0)
  })
})

test('dashboard authorization denial clears the complete multi-server snapshot', async () => {
  const multi = { ...options, config: { ...options.config, servers: [...options.config.servers, { id: 'backup', enabled: true }] } }
  await exerciseController(
    () => useServerDashboardController(multi),
    async ({ getController, setResponse, poll }) => {
      assert.equal(getController().requestCount, 2)
      assert.equal(getController().serverRows.filter((row) => row.source).length, 2)
      setResponse(() => Response.json({ error: 'Authentication required' }, { status: 401 }))
      await poll()
      assert.equal(getController().requestCount, 0)
      assert.equal(getController().serverRows.filter((row) => row.source).length, 0)
      assert.match(getController().fetchError, /authentication/)
    },
    () => Response.json([
      { id: 'dns', status: 'online', entries: [entry] },
      { id: 'backup', status: 'online', entries: [entry] },
    ]),
  )
})

test('an older response pending during a full refresh cannot overwrite its required rescan boundary', async () => {
  await exerciseController(
    () => useQueryLogController(options, true),
    async ({ getController, requests, setResponse, poll }) => {
      const now = Date.now()
      const page = (timestamp) =>
        Response.json({
          id: 'dns',
          name: 'DNS',
          status: 'online',
          entries: [entry],
          total: 900,
          paged: true,
          nextCursor: { timestamp, key: String(timestamp) },
        })
      Date.now = () => now + 61_000
      setResponse(() => page(100))
      await poll()
      let release
      let pending
      setResponse(
        () =>
          new Promise((resolve) => {
            release = resolve
          }),
      )
      await act(async () => {
        pending = getController().loadOlderLogs()
        await flush()
      })
      Date.now = () => now + 122_000
      setResponse(() => page(150))
      await poll()
      await act(async () => {
        release(page(50))
        await pending
        await flush()
      })
      setResponse(() => page(120))
      await act(async () => {
        await getController().loadOlderLogs()
        await flush()
      })
      assert.match(requests.at(-1), /before=150/)
    },
  )
})

test('older-page retention can replace an expired row without changing loaded count or total', () => {
  const record = (time) => ({ ...entry, time: new Date(time).toISOString() })
  const current = [{ id: 'dns', name: 'DNS', status: 'online', entries: [record(1_000), record(5_000)], total: 1_000 }]
  const updated = appendOlderQueryLogPages(current, [
    {
      id: 'dns',
      name: 'DNS',
      status: 'online',
      entries: [record(3_000)],
      total: 1_000,
      paged: true,
      retentionStart: 1_500,
    },
  ])
  assert.deepEqual(
    updated[0].entries.map((row) => Date.parse(row.time)),
    [5_000, 3_000],
  )
})

test('delayed pages cannot revive rows older than the most recent retention cutoff', () => {
  const record = (time) => ({ ...entry, time: new Date(time).toISOString() })
  const initial = [
    { id: 'dns', name: 'DNS', status: 'online', entries: [record(5_000)], total: 1_000, retentionStart: 1_000 },
  ]
  const refresh = {
    id: 'dns',
    name: 'DNS',
    status: 'online',
    entries: [],
    incremental: true,
    total: 1_000,
    retentionStart: 2_000,
  }
  const latest = mergeQueryLogSource(initial, refresh)
  const olderRefresh = appendOlderQueryLogPages(initial, [{ ...refresh, incremental: false, paged: true }])
  assert.equal(olderRefresh[0].retentionStart, 2_000)
  assert.equal(latest[0].retentionStart, 2_000)
  const page = {
    id: 'dns',
    name: 'DNS',
    status: 'online',
    entries: [record(1_500), record(3_000)],
    total: 1_000,
    paged: true,
    nextCursor: { timestamp: 3_000, key: 'older' },
    retentionStart: 1_000,
  }
  for (const reconcile of [mergeQueryLogSource, (sources, incoming) => appendOlderQueryLogPages(sources, [incoming])]) {
    for (const current of [latest, olderRefresh]) {
      const updated = reconcile(current, page)
      assert.deepEqual(
        updated[0].entries.map((row) => Date.parse(row.time)),
        [5_000, 3_000],
      )
      assert.equal(updated[0].retentionStart, 2_000)
    }
  }
})
