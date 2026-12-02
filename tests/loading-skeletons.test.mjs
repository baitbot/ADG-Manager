import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { Window } from 'happy-dom'
import App from '../src/App.tsx'
import { DashboardSkeleton, QueryLogSkeleton, SettingsSkeleton } from '../src/components/LoadingSkeletons.tsx'
import { QueryLogPage } from '../src/pages/QueryLogPage.tsx'
import { ServerDashboard } from '../src/pages/ServerDashboard.tsx'
import { SettingsPage } from '../src/pages/SettingsPage.tsx'
import { dashboardResponse } from './dashboard-fixture.mjs'

const server = { id: 'home', name: 'Home DNS', url: 'http://dns.example', username: '', password: '', enabled: true }
const config = { schema_version: 1, query_log_retention_days: 30, servers: [server] }
const props = { config, status: 'loading', error: '', hasManagerSession: false, onOpenSettings: () => {} }

test('skeletons mark busy content and hide decorative placeholders', () => {
  for (const Component of [DashboardSkeleton, QueryLogSkeleton, SettingsSkeleton]) {
    const markup = renderToStaticMarkup(React.createElement(Component))
    assert.match(markup, /aria-busy="true"/)
    assert.doesNotMatch(markup, /role="status"/)
    assert.match(markup, /aria-hidden="true"/)
    assert.doesNotMatch(markup, /<input|<button/)
  }
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')
  assert.match(css, /animation: skeleton-shimmer 1\.6s ease-in-out infinite/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.skeleton::after\s*\{\s*animation: none;/)
})

test('all pages show skeletons while configuration loads, not token or empty states', () => {
  for (const Component of [QueryLogPage, ServerDashboard, SettingsPage]) {
    const markup = renderToStaticMarkup(React.createElement(Component, props))
    assert.match(markup, /loading-skeleton/)
    assert.match(markup, /role="status"/)
    assert.doesNotMatch(markup, /Manager token required|No recent DNS requests|No servers configured/)
  }
})

test('settled empty, disabled, authorization and error states do not show skeletons', () => {
  for (const Component of [QueryLogPage, ServerDashboard]) {
    for (const state of [
      { status: 'needs-token' },
      { status: 'error', error: 'Unavailable' },
      { status: 'ready', hasManagerSession: true, config: { ...config, servers: [] } },
      { status: 'ready', hasManagerSession: true, config: { ...config, servers: [{ ...server, enabled: false }] } },
    ]) {
      const markup = renderToStaticMarkup(React.createElement(Component, { ...props, ...state }))
      assert.doesNotMatch(markup, /loading-skeleton/)
    }
  }
})

test('slow session, configuration and data loads use skeletons; background refresh preserves data', async () => {
  const browser = new Window({ url: 'http://localhost/#logs' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'DOMException', 'IS_REACT_ACT_ENVIRONMENT']
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  browser.matchMedia = (media) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} })
  Object.assign(globalThis, {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    DOMException: browser.DOMException,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const originalFetch = globalThis.fetch
  let resolveSession
  let resolveConfig
  const dataResponses = []
  const source = {
    id: server.id,
    name: server.name,
    status: 'online',
    checkedAt: new Date().toISOString(),
    total: 1,
    entries: [
      {
        time: Date.now(),
        question: { name: 'loaded.example', type: 'A' },
        client: '192.0.2.1',
        reason: 'NotFilteredNotFound',
      },
    ],
  }
  globalThis.fetch = async (input) => {
    const url = new URL(String(input), browser.location.href)
    if (url.pathname === '/api/session')
      return new Promise((resolve) => {
        resolveSession = resolve
      })
    if (url.pathname === '/api/config')
      return new Promise((resolve) => {
        resolveConfig = resolve
      })
    if (url.pathname === '/api/query-log/home')
      return new Promise((resolve) => {
        dataResponses.push(resolve)
      })
    if (url.pathname === '/api/dashboard') {
      const result = await new Promise((resolve) => dataResponses.push(resolve))
      return result.ok ? dashboardResponse([await result.json()]) : result
    }
    if (url.pathname === '/api/filtering/status') return Response.json({ domains: [], clients: [] })
    return new Response('Not found', { status: 404 })
  }
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const click = async (label) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent.includes(label))
    assert.ok(button, `Missing button: ${label}`)
    await act(async () => {
      button.click()
      await flush()
    })
  }
  try {
    await act(async () => {
      root.render(React.createElement(App))
      await flush()
    })
    assert.ok(host.querySelector('.query-log-skeleton'))
    const sessionStatus = host.querySelector('.log-panel [role="status"]')
    assert.ok(sessionStatus)
    assert.equal(sessionStatus.closest('[aria-busy="true"]'), null)
    assert.equal(sessionStatus.textContent, 'Loading DNS requests…')
    assert.doesNotMatch(host.textContent, /Manager token required/)
    await click('Settings')
    assert.ok(host.querySelector('.settings-skeleton'))
    const settingsStatus = host.querySelector('.settings-form [role="status"]')
    assert.ok(settingsStatus)
    assert.equal(settingsStatus.closest('[aria-busy="true"]'), null)
    assert.equal(host.querySelector('.add-server').disabled, true)
    await act(async () => {
      resolveSession(Response.json({ expiresAt: Date.now() + 60_000 }))
      await flush()
    })
    await act(async () => {
      await new Promise((resolve) => browser.setTimeout(resolve, 300))
      await flush()
    })
    assert.ok(host.querySelector('.settings-skeleton'))
    assert.ok(resolveConfig)
    await act(async () => {
      resolveConfig(Response.json(config))
      await flush()
    })
    assert.equal(host.querySelector('.loading-skeleton'), null)
    assert.equal(host.querySelector('.settings-form [role="status"]'), settingsStatus)
    assert.equal(settingsStatus.textContent, '')
    assert.match(host.textContent, /Home DNS/)

    await click('Query log')
    assert.ok(host.querySelector('.query-log-skeleton'))
    const queryStatus = host.querySelector('.log-panel [role="status"]')
    assert.ok(queryStatus)
    assert.equal(queryStatus.closest('[aria-busy="true"]'), null)
    await click('Pause')
    await act(async () => {
      dataResponses.shift()(Response.json(source))
      await flush()
      await flush()
    })
    assert.equal(host.querySelector('.loading-skeleton'), null)
    assert.equal(host.querySelector('.log-panel [role="status"]'), queryStatus)
    assert.equal(queryStatus.textContent, '')
    assert.match(host.textContent, /loaded\.example/)

    await click('DNS servers')
    assert.equal(host.querySelector('.dashboard-skeleton'), null)
    assert.ok(host.querySelector('.server-overview-card'))
    assert.ok(host.querySelector('.server-card-metrics[aria-busy="true"]'))
    const dashboardStatus = host.querySelector('.content [role="status"]')
    assert.ok(dashboardStatus)
    assert.equal(dashboardStatus.closest('[aria-busy="true"]'), null)
    assert.ok(host.querySelector('.server-stat-grid .skeleton'))
    await act(async () => {
      dataResponses.shift()(Response.json(source))
      await flush()
    })
    assert.equal(host.querySelector('.loading-skeleton'), null)
    assert.equal(host.querySelector('.content [role="status"]'), dashboardStatus)
    assert.equal(dashboardStatus.textContent, '')
    assert.match(host.textContent, /loaded\.example/)
    await click('Refresh')
    assert.equal(host.querySelector('.loading-skeleton'), null)
    assert.match(host.textContent, /loaded\.example/)
    await act(async () => {
      dataResponses.shift()(Response.json(source))
      await flush()
    })

    await click('Query log')
    assert.ok(host.querySelector('.query-log-skeleton'))
    await click('Pause')
    await act(async () => {
      dataResponses.shift()(Response.json({ error: 'Unavailable' }, { status: 503 }))
      await flush()
      await flush()
    })
    assert.equal(host.querySelector('.loading-skeleton'), null)
    assert.match(host.textContent, /Offline|No query logs available/)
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

test('MVC views do not make HTTP requests', () => {
  for (const path of ['App.tsx', 'pages/QueryLogPage.tsx', 'pages/ServerDashboard.tsx', 'pages/SettingsPage.tsx']) {
    const source = readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\bfetch\s*\(/)
  }
})
