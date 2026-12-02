import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import test from 'node:test'
import App from '../src/App.tsx'
import { queryLogDateRange, queryLogQuickDates } from '../src/queryLogs.ts'
import { dashboardResponse } from './dashboard-fixture.mjs'

const writeToken = 'test-write-token-that-is-long-enough-12345'

test('browser app loads logs and supports navigation, filters, settings, and theme changes', async () => {
  const browser = new Window({ url: 'http://localhost/#logs' })
  const restore = new Map()
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'DOMException', 'PointerEvent']) {
    restore.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  const server = {
    id: 'home-dns',
    name: 'Home DNS',
    url: 'http://dns.example',
    username: '',
    password: '',
    password_configured: true,
    enabled: true,
  }
  const config = { schema_version: 1, query_log_retention_days: 30, servers: [server] }
  const source = {
    id: server.id,
    name: server.name,
    status: 'online',
    checkedAt: new Date().toISOString(),
    total: 1200,
    timings: { dnsFetchMs: 1250, databaseWriteMs: 2.5 },
    entries: [
      {
        time: Date.now(),
        question: { name: 'example.org', type: 'A' },
        client: '192.0.2.1',
        client_info: { name: 'Laptop' },
        reason: 'FilteredBlackList',
        elapsedMs: 1.2,
      },
    ],
  }
  const allowedEntry = {
    ...source.entries[0],
    question: { name: 'allowed.example.org', type: 'A' },
    client: '2001:db8::1',
    client_info: undefined,
    reason: 'NotFilteredNotFound',
  }
  const rankingRequests = []
  browser.matchMedia = (media) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })
  Object.assign(globalThis, {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    DOMException: browser.DOMException,
    PointerEvent: browser.PointerEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const originalFetch = globalThis.fetch
  let configRequests = 0
  let activeSession = false
  const queryRequests = []
  const historicalTime = new Date(2026, 9, 4, 23, 59, 59, 999).getTime()
  const historicalEntry = {
    ...source.entries[0],
    time: historicalTime,
    question: { name: 'historic.example.org', type: 'AAAA' },
  }
  let delayedPage
  let finishConfigSave
  let finishPrune
  let pruneRequests = 0
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), browser.location.href)
    if (url.pathname === '/api/session') {
      if (init.method === 'POST') {
        assert.equal(new Headers(init.headers).get('X-Manager-Request'), '1')
        assert.deepEqual(JSON.parse(init.body), { token: writeToken })
        activeSession = true
        return Response.json({ expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1_000 })
      }
      if (init.method === 'DELETE') {
        assert.equal(new Headers(init.headers).get('X-Manager-Request'), '1')
        activeSession = false
        return Response.json({ status: 'signed-out' })
      }
      return activeSession
        ? Response.json({ expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1_000 })
        : Response.json({ error: 'No active manager session.' }, { status: 401 })
    }
    if (url.pathname === '/api/config') {
      configRequests += 1
      assert.equal(activeSession, true)
      assert.equal(new Headers(init.headers).has('Authorization'), false)
      if (init.method === 'PUT') {
        const nextConfig = JSON.parse(init.body)
        return new Promise((resolve) => {
          finishConfigSave = () => {
            Object.assign(config, nextConfig)
            resolve(Response.json(config))
          }
        })
      }
      return Response.json(config)
    }
    if (url.pathname === '/api/dashboard') {
      assert.equal(activeSession, true)
      return dashboardResponse([{ ...source, entries: [...source.entries, allowedEntry] }])
    }
    if (url.pathname === '/api/dashboard/ranking') {
      assert.equal(activeSession, true)
      rankingRequests.push(url.searchParams)
      const entry = url.searchParams.get('outcome') === 'blocked' ? source.entries[0] : allowedEntry
      return Response.json({ requests: [{ serverId: source.id, serverName: source.name, entry }] })
    }
    if (url.pathname === `/api/query-log/${server.id}`) {
      assert.equal(activeSession, true)
      assert.equal(new Headers(init.headers).has('Authorization'), false)
      queryRequests.push(url)
      if (url.searchParams.has('domain')) return Response.json({ ...source, total: 1 })
      if (url.searchParams.has('start') || url.searchParams.has('end')) {
        if (url.searchParams.has('before')) {
          return new Promise((resolve) => {
            delayedPage = () =>
              resolve(
                Response.json({
                  ...source,
                  entries: [{ ...historicalEntry, question: { name: 'stale.example.org', type: 'A' } }],
                  total: 2,
                  paged: true,
                  nextCursor: null,
                }),
              )
          })
        }
        return Response.json({
          ...source,
          entries: [historicalEntry],
          total: 2,
          paged: true,
          nextCursor: { timestamp: historicalTime, key: 'history-cursor' },
        })
      }
      return Response.json(source)
    }
    if (url.pathname === '/api/filtering/status') {
      assert.equal(activeSession, true)
      assert.equal(new Headers(init.headers).has('Authorization'), false)
      assert.equal(new Headers(init.headers).get('X-Manager-Request'), '1')
      const body = JSON.parse(init.body)
      return Response.json({
        domains: body.domains.map((domain) => ({ domain, state: 'allowed', servers: [] })),
        clients: body.clients.map((client) => ({ client, state: 'allowed', servers: [] })),
      })
    }
    if (url.pathname === '/api/filtering/action')
      return Response.json({ rolledBack: false, results: [{ name: server.name, success: true }] })
    if (url.pathname === '/api/query-log/prune') {
      assert.equal(init.method, 'POST')
      assert.equal(new Headers(init.headers).get('X-Manager-Request'), '1')
      assert.equal(new Headers(init.headers).get('Accept'), 'application/x-ndjson')
      pruneRequests += 1
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"type":"progress","percent":'))
          controller.enqueue(encoder.encode('10}\n'))
          finishPrune = () => {
            const result = { deleted: 2, retention_days: config.query_log_retention_days }
            controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'complete', result })}\n`))
            controller.close()
          }
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } })
    }
    return new Response('Not found', { status: 404 })
  }

  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  let root = createRoot(host)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const findButton = (label) => [...host.querySelectorAll('button')].find((item) => item.textContent?.includes(label))
  const click = async (selector) => {
    const button = findButton(selector)
    assert.ok(button, `Missing button: ${selector}`)
    await act(async () => {
      button.click()
      await flush()
    })
  }

  try {
    await act(async () => {
      root.render(React.createElement(App))
      await flush()
      await flush()
    })
    assert.match(host.textContent, /Manager token required/)
    const initialHelp = host.querySelector('[aria-label="Performance metrics"]')
    assert.ok(initialHelp)
    assert.equal(browser.document.querySelector('[role="tooltip"]'), null)
    await act(async () => {
      initialHelp.dispatchEvent(new browser.MouseEvent('mouseover', { bubbles: true }))
    })
    assert.ok(browser.document.querySelector('[role="tooltip"]'))
    await act(async () => {
      browser.document.body.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(browser.document.querySelector('[role="tooltip"]'), null)
    await act(async () => initialHelp.focus())
    assert.match(browser.document.querySelector('[role="tooltip"]').textContent, /Connect the manager/)
    await act(async () => {
      initialHelp.dispatchEvent(new browser.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      initialHelp.blur()
    })
    assert.equal(browser.document.querySelector('[role="tooltip"]'), null)
    assert.equal(host.querySelector('.version-label').textContent, 'dev')
    assert.equal(host.querySelector('.loading-mark'), null)
    assert.equal(configRequests, 0)
    await click('Open settings')
    assert.match(host.textContent, /Manager token/)
    await act(async () => root.unmount())
    browser.localStorage.setItem(
      'adg-manager-write-token',
      JSON.stringify({ token: writeToken, expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1_000 }),
    )
    browser.location.hash = '#logs'
    root = createRoot(host)
    await act(async () => {
      root.render(React.createElement(App))
      await flush()
      await flush()
    })
    assert.equal(activeSession, true)
    assert.equal(browser.localStorage.getItem('adg-manager-write-token'), null)
    await act(async () => {
      await new Promise((resolve) => browser.setTimeout(resolve, 400))
      await flush()
      await flush()
    })
    assert.match(host.textContent, /example\.org/)
    assert.match(host.textContent, /Laptop/)
    const help = host.querySelector('[aria-label="Performance metrics"]')
    await act(async () => {
      help.dispatchEvent(new browser.MouseEvent('mouseover', { bubbles: true }))
    })
    const tooltip = browser.document.querySelector('[role="tooltip"]')
    assert.ok(tooltip)
    assert.equal(tooltip.parentElement.tagName, 'BODY')
    assert.match(tooltip.style.left, /^\d+px$/)
    assert.match(tooltip.style.top, /^\d+px$/)
    assert.equal(help.getAttribute('aria-describedby'), tooltip.id)
    assert.match(tooltip.textContent, /Home DNS/)
    assert.match(tooltip.textContent, /API → frontend[\d.]+ ms/)
    assert.match(tooltip.textContent, /Database write2\.50 ms/)
    assert.match(tooltip.textContent, /DNS server → API1\.25 s/)
    await act(async () => {
      help.dispatchEvent(new browser.MouseEvent('mouseout', { bubbles: true, relatedTarget: host }))
    })
    assert.equal(browser.document.querySelector('[role="tooltip"]'), null)
    assert.match(host.textContent, /Blocked/)
    assert.equal(host.querySelector('.filter-hint'), null)
    assert.doesNotMatch(host.textContent, /Filter requests/)
    assert.doesNotMatch(host.textContent, /Load older requests/)
    assert.equal(host.querySelector('.row-count').textContent, '1200 records · 1 loaded')
    const resultFilter = host.querySelectorAll('.filter-control select')[1]
    await act(async () => {
      resultFilter.value = 'allowed'
      resultFilter.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    assert.equal(host.querySelector('.row-count').textContent, '1200 records · 0 matching loaded')
    await click('Clear filters')
    assert.equal(host.querySelector('.row-count').textContent, '1200 records · 1 loaded')

    assert.match(host.textContent, /POLLING · 1 SEC/)
    await click('Pause')
    assert.match(host.textContent, /PAUSED/)
    const typeFilter = host.querySelectorAll('.filter-control select')[2]
    await act(async () => {
      typeFilter.value = 'A'
      typeFilter.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    await click('Advanced')
    assert.equal(
      host.querySelector('[aria-controls="query-log-advanced-filters"]').getAttribute('aria-expanded'),
      'true',
    )
    const setDate = async (index, value) => {
      const input = host.querySelectorAll('.date-picker-value input')[index]
      await act(async () => {
        input.value = value
        // React detects input event support before Happy DOM is installed in this test.
        const propsKey = Object.keys(input).find((key) => key.startsWith('__reactProps$'))
        input[propsKey].onChange({ target: input })
        await flush()
      })
    }
    await setDate(0, '2026-10-04')
    await setDate(1, '2026-10-04')
    await act(async () => {
      host.querySelector('[aria-label="Open through date calendar"]').click()
      await flush()
      browser.document.querySelector('[data-date="2026-10-04"]').click()
      await flush()
    })
    assert.equal(browser.document.querySelector('.date-picker-dialog'), null)
    await click('Apply dates')
    assert.equal(typeFilter.value, 'A')
    assert.deepEqual(
      [...typeFilter.options].map((option) => option.value),
      ['all', 'A', 'AAAA'],
    )
    assert.match(host.textContent, /No matching requests/)
    assert.equal(host.querySelector('.row-count').textContent, '2 records · 0 matching loaded')
    await act(async () => {
      typeFilter.value = 'all'
      typeFilter.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    assert.match(host.textContent, /historic\.example\.org/)
    assert.equal(host.querySelector('.row-count').textContent, '2 records · 1 matching loaded')
    const datedRequest = queryRequests.at(-1)
    assert.equal(Number(datedRequest.searchParams.get('start')), new Date(2026, 9, 4).getTime())
    assert.equal(Number(datedRequest.searchParams.get('end')), new Date(2026, 9, 5).getTime())
    assert.equal(datedRequest.searchParams.has('since'), false)
    await setDate(0, '2026-10-05')
    const beforeInvalidRange = queryRequests.length
    await click('Apply dates')
    assert.match(host.querySelector('[role="alert"]').textContent, /From date must be on or before/)
    assert.equal(queryRequests.length, beforeInvalidRange)

    const dateResultFilter = host.querySelectorAll('.filter-control select')[1]
    await act(async () => {
      dateResultFilter.value = 'allowed'
      dateResultFilter.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    assert.match(host.textContent, /No matching requests/)
    assert.equal(host.querySelector('.load-older-logs'), null)
    await act(async () => {
      dateResultFilter.value = 'all'
      dateResultFilter.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    const tableScroll = host.querySelector('.table-scroll')
    assert.ok(tableScroll)
    Object.defineProperties(tableScroll, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 600 },
    })
    const beforeScroll = queryRequests.length
    await act(async () => {
      tableScroll.scrollTop = 0
      tableScroll.dispatchEvent(new browser.Event('scroll'))
      await flush()
    })
    assert.equal(queryRequests.length, beforeScroll)
    await act(async () => {
      tableScroll.scrollTop = 1350
      tableScroll.dispatchEvent(new browser.Event('scroll'))
      tableScroll.dispatchEvent(new browser.Event('scroll'))
      await flush()
    })
    assert.equal(queryRequests.length, beforeScroll + 1, 'Scrolling must load one page without duplicate requests')
    const olderRequest = queryRequests.at(-1)
    assert.equal(olderRequest.searchParams.get('start'), datedRequest.searchParams.get('start'))
    assert.equal(olderRequest.searchParams.get('end'), datedRequest.searchParams.get('end'))
    assert.equal(olderRequest.searchParams.get('beforeKey'), 'history-cursor')
    assert.ok(delayedPage)
    await click('Clear')
    await act(async () => {
      delayedPage()
      await flush()
    })
    assert.doesNotMatch(host.textContent, /stale\.example\.org|historic\.example\.org/)
    assert.match(host.textContent, /example\.org/)
    assert.equal(host.querySelector('.row-count').textContent, '1200 records · 1 loaded')
    assert.equal(host.querySelector('.date-picker-value input').value, '')
    assert.equal(typeFilter.value, 'all')
    assert.deepEqual(
      [...typeFilter.options].map((option) => option.value),
      ['all', 'A'],
    )
    assert.equal(queryRequests.at(-1).searchParams.has('start'), false)

    await setDate(0, '2026-10-07')
    await setDate(1, '2026-10-06')
    await click('Apply dates')
    assert.match(host.querySelector('[role="alert"]').textContent, /From date must be on or before/)
    await act(async () => {
      dateResultFilter.value = 'allowed'
      dateResultFilter.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    for (const days of [3, 7, 30]) {
      const dates = queryLogQuickDates(days)
      const range = queryLogDateRange(dates.from, dates.through)
      await click(`Last ${days} days`)
      const inputs = host.querySelectorAll('.date-picker-value input')
      assert.equal(inputs[0].value, dates.from)
      assert.equal(inputs[1].value, dates.through)
      assert.equal(dateResultFilter.value, 'allowed')
      assert.equal(host.querySelector('[role="alert"]'), null)
      const request = queryRequests.at(-1)
      assert.equal(Number(request.searchParams.get('start')), range.start)
      assert.equal(Number(request.searchParams.get('end')), range.end)
      const activePresets = host.querySelectorAll('.date-filter-presets button[aria-pressed="true"]')
      assert.equal(activePresets.length, 1)
      assert.equal(activePresets[0].textContent, `Last ${days} days`)
    }
    await setDate(0, '2026-01-01')
    assert.equal(host.querySelector('.date-filter-presets button[aria-pressed="true"]'), null)
    await click('Clear filters')
    assert.equal(host.querySelector('.date-filter-presets button[aria-pressed="true"]'), null)
    assert.equal(host.querySelector('.date-picker-value input').value, '')
    assert.equal(queryRequests.at(-1).searchParams.has('start'), false)

    await click('Settings')
    assert.match(host.textContent, /Clear saved password/)
    const retention = host.querySelector('input[type="number"]')
    const prune = findButton('Prune expired records')
    assert.equal(prune.disabled, false)
    await act(async () => {
      retention.value = '60'
      retention.dispatchEvent(new browser.Event('input', { bubbles: true }))
    })
    assert.equal(prune.disabled, true, 'Pruning must wait for edited retention to be saved')
    await click('Save configuration')
    assert.ok(finishConfigSave)
    assert.equal(prune.disabled, true, 'Pruning must wait for the save response')
    assert.equal(pruneRequests, 0)
    await act(async () => {
      finishConfigSave()
      await flush()
    })
    assert.equal(prune.disabled, false)
    await click('Prune expired records')
    assert.equal(pruneRequests, 1)
    assert.match(host.textContent, /Pruning expired records: 10%/)
    assert.equal(findButton('Save configuration').disabled, true)
    await act(async () => {
      finishPrune()
      await flush()
    })
    assert.match(host.textContent, /Pruned 2 records older than 60 days/)
    assert.equal(findButton('Save configuration').disabled, false)

    let copiedJson
    const clipboard = { writeText: async (json) => { copiedJson = json } }
    Object.defineProperty(browser.navigator, 'clipboard', {
      configurable: true,
      value: clipboard,
    })
    await click('Copy JSON')
    const exportedConfig = JSON.parse(copiedJson)
    assert.equal(exportedConfig.query_log_retention_days, 60)
    assert.equal(exportedConfig.servers[0].id, 'home-dns')
    assert.equal('password' in exportedConfig.servers[0], false)
    assert.equal('password_configured' in exportedConfig.servers[0], false)
    assert.equal(host.querySelector('output').textContent, 'Configuration JSON copied.')

    Object.defineProperty(browser.navigator, 'clipboard', { value: undefined })
    await click('Copy JSON')
    assert.match(host.querySelector('output').textContent, /Clipboard unavailable/)
    assert.equal(host.querySelector('textarea[aria-label="Exported configuration JSON"]').value, copiedJson)
    Object.defineProperty(browser.navigator, 'clipboard', { value: clipboard })
    await click('Copy JSON')

    let download
    let downloadFilename
    const originalCreateObjectURL = URL.createObjectURL
    URL.createObjectURL = (blob) => {
      download = blob
      return originalCreateObjectURL(blob)
    }
    const trackDownload = (event) => {
      if (!event.target.download) return
      downloadFilename = event.target.download
      event.preventDefault()
    }
    browser.document.addEventListener('click', trackDownload)
    try {
      await click('Download JSON')
      assert.equal(downloadFilename, 'adguard-manager-config.json')
      assert.match(download.type, /^application\/json(?:;|$)/)
      assert.equal(await download.text(), copiedJson)
    } finally {
      URL.createObjectURL = originalCreateObjectURL
      browser.document.removeEventListener('click', trackDownload)
    }

    const importField = host.querySelector('textarea')
    const paste = (json) => act(async () => {
      importField.value = json
      importField.dispatchEvent(new browser.Event('input', { bubbles: true }))
    })
    const requestsBeforeImport = configRequests
    await paste('{oops')
    await click('Load JSON into Settings')
    assert.match(host.textContent, /Enter a valid JSON configuration/)
    assert.equal(retention.value, '60')
    await paste(JSON.stringify({ ...exportedConfig, query_log_retention_days: 90 }))
    await click('Load JSON into Settings')
    assert.equal(retention.value, '90')
    assert.match(host.textContent, /Clear saved password/)
    assert.match(host.querySelectorAll('output')[1].textContent, /Configuration loaded into Settings/)

    const fileInput = host.querySelector('input[type="file"]')
    Object.defineProperty(fileInput, 'files', {
      value: [new File([JSON.stringify({ ...exportedConfig, query_log_retention_days: 120 })], 'config.json')],
    })
    await act(async () => {
      fileInput.dispatchEvent(new browser.Event('change', { bubbles: true }))
      await flush()
    })
    await click('Load JSON into Settings')
    assert.equal(retention.value, '120')
    assert.equal(configRequests, requestsBeforeImport, 'Import should only update the draft')
    await click('Save configuration')
    await act(async () => {
      finishConfigSave()
      await flush()
    })
    assert.equal(config.query_log_retention_days, 120)
    await click('Add server')
    assert.match(host.textContent, /New AdGuard server/)

    await click('DNS servers')
    assert.match(host.textContent, /DNS traffic/)
    assert.match(host.textContent, /Top domains/)
    const outcomeCards = [...host.querySelectorAll('.top-outcomes-grid .top-insight-card')]
    assert.deepEqual(
      outcomeCards.map((card) => [card.querySelector('h2').textContent, card.querySelector('ol button').textContent]),
      [
        ['Top blocked domains', 'example.org'],
        ['Top blocked client IPs', '192.0.2.1'],
        ['Top allowed domains', 'allowed.example.org'],
        ['Top allowed client IPs', '2001:db8::1'],
      ],
    )
    const rankingCases = [
      ['domain', 'blocked', 'example.org', 'Client: 192.0.2.1'],
      ['client', 'blocked', '192.0.2.1', 'Domain: example.org'],
      ['domain', 'allowed', 'allowed.example.org', 'Client: 2001:db8::1'],
      ['client', 'allowed', '2001:db8::1', 'Domain: allowed.example.org'],
    ]
    let blockedQueryHref
    for (const [index, [kind, outcome, value, counterpart]] of rankingCases.entries()) {
      const trigger = outcomeCards[index].querySelector('ol button')
      await act(async () => {
        trigger.focus()
        trigger.click()
        await flush()
      })
      const dialog = host.querySelector('.ranking-details[open]')
      assert.ok(dialog)
      assert.equal(dialog.querySelector('h2').textContent, value)
      if (kind === 'client' && outcome === 'blocked') {
        assert.match(dialog.querySelector('header').textContent, /Hostname: Laptop/)
      } else {
        assert.doesNotMatch(dialog.querySelector('header').textContent, /Hostname:/)
      }
      assert.match(dialog.textContent, new RegExp(`1 ${outcome} request`))
      assert.equal(dialog.querySelector('li strong').textContent, counterpart)
      const queryLink = dialog.querySelector('li strong a')
      const serverLink = dialog.querySelector('li a[title="Open AdGuard Home"]')
      assert.equal(queryLink.target, '_blank')
      assert.equal(serverLink.href, `${server.url}/`)
      if (index === 0) blockedQueryHref = queryLink.getAttribute('href')
      const params = rankingRequests.at(-1)
      assert.deepEqual([params.get('kind'), params.get('outcome'), params.get('value')], [kind, outcome, value])
      assert.deepEqual(params.getAll('server'), [server.id])
      assert.equal(Number(params.get('end')) - Number(params.get('start')), 86_400_000)
      await act(async () => {
        dialog.querySelector('[aria-label="Close ranking details"]').click()
        await flush()
      })
      assert.equal(host.querySelector('.ranking-details'), null)
      assert.equal(browser.document.activeElement, trigger)
    }

    const theme = host.querySelector('[aria-label^="Switch theme"]')
    assert.ok(theme)
    await act(async () => {
      theme.click()
      await flush()
    })
    assert.ok(browser.document.documentElement.classList.contains('dark'))
    await act(async () => root.unmount())
    browser.location.hash = blockedQueryHref
    root = createRoot(host)
    await act(async () => {
      root.render(React.createElement(App))
      await flush()
      await flush()
    })
    await act(async () => {
      await new Promise((resolve) => browser.setTimeout(resolve, 400))
      await flush()
    })
    const scope = host.querySelector('.linked-query-scope')
    assert.ok(scope, `${browser.location.href}: ${host.textContent}`)
    assert.match(scope.textContent, /blocked requests for example\.org from 192\.0\.2\.1 on Home DNS/)
    const query = queryRequests.at(-1)
    assert.equal(query.pathname, '/api/query-log/home-dns')
    assert.equal(query.searchParams.get('domain'), 'example.org')
    assert.equal(query.searchParams.get('client'), '192.0.2.1')
    assert.equal(query.searchParams.get('outcome'), 'blocked')
    assert.equal(Number(query.searchParams.get('end')) - Number(query.searchParams.get('start')), 86_400_000)
    assert.match(host.querySelector('.query-log-table').textContent, /example\.org/)
    await click('Clear')
    assert.equal(browser.location.hash, '#logs')
    assert.equal(host.querySelector('.linked-query-scope'), null)
  } finally {
    await act(async () => root.unmount())
    browser.happyDOM.abort()
    globalThis.fetch = originalFetch
    for (const [key, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
