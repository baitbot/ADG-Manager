import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import test from 'node:test'
import {
  clientToggle,
  compareFilteringTargets,
  domainToggle,
  filteringActionTitle,
  formatMilliseconds,
  formatQueryLatency,
  mergeQueryLogEntries,
  getThemeLabel,
  initialPage,
  mostQueriedDomain,
  nextTheme,
  parseLatencyMilliseconds,
  queryEntryElapsed,
  queryEntryKey,
  queryLatencyMilliseconds,
  queryRecord,
  queryResult,
  queryTimestamp,
  queryUpstream,
  readCachedWriteToken,
  readSidebarState,
  readTheme,
  rowIndexAtOffset,
  serverColor,
  topQueryValues,
  queryDomainName,
  queryLogEmptyState,
  queryLogFeedState,
  querySourceClass,
  querySourceLabel,
  QueryLogPage,
  ServerDashboard,
  SettingsPage,
  default as App,
} from '../src/App.tsx'

test('theme helpers read, label, and cycle supported themes', () => {
  assert.equal(getThemeLabel('system'), 'System theme')
  assert.equal(nextTheme('system'), 'dark')
  assert.equal(nextTheme('dark'), 'light')
  assert.equal(nextTheme('light'), 'dark')
})

test('initial page follows supported hashes and defaults to query log', () => {
  for (const [hash, expected] of [
    ['#servers', 'servers'],
    ['#settings', 'settings'],
    ['', 'logs'],
    ['#unknown', 'logs'],
  ]) {
    assert.equal(initialPage({ hash }), expected)
  }
})

test('query log helpers format source, time, status, and empty states', () => {
  assert.equal(querySourceClass('offline'), 'source-offline')
  assert.equal(querySourceClass('pending'), '')
  assert.equal(querySourceLabel('online'), ' · Online')
  assert.equal(querySourceLabel(), ' · Checking')
  assert.equal(queryLogEmptyState(true, true, true).title, 'No matching requests')
  assert.equal(queryLogEmptyState(false, true, false).title, 'No query logs available')
  assert.equal(queryLogEmptyState(false, false, true).title, 'Fetching query logs…')
  assert.equal(queryLogEmptyState(false, false, false).title, 'No recent DNS requests')
  assert.equal(queryLogFeedState(null, false), 'Waiting for first check')
})

test('query helpers handle missing fields and chart boundaries', () => {
  assert.equal(queryDomainName({ host: 'fallback.example' }), 'fallback.example')
  assert.equal(queryDomainName({}), '')
  assert.equal(compareFilteringTargets('a', 'b'), -1)
  assert.equal(compareFilteringTargets('b', 'a'), 1)
  assert.equal(compareFilteringTargets('a', 'a'), 0)
})

test('filtering controls describe blocked, allowed, mixed, and unavailable states', () => {
  assert.equal(domainToggle('blocked', 'example.org').action, 'allow-domain')
  assert.equal(domainToggle('allowed', 'example.org').action, 'block-domain')
  assert.equal(domainToggle('mixed', 'example.org').disabled, false)
  assert.equal(domainToggle('unknown', 'example.org').disabled, true)
  assert.equal(domainToggle(undefined, 'example.org').disabled, true)
  assert.equal(clientToggle('blocked', '192.0.2.1').action, 'allow-client')
  assert.equal(clientToggle('allowed', '192.0.2.1').action, 'block-client')
  assert.match(clientToggle('mixed', '192.0.2.1').description, /different access rules/)
  assert.equal(clientToggle('unknown', '192.0.2.1').disabled, true)
  assert.equal(clientToggle(undefined, '192.0.2.1').disabled, true)
  const toggle = domainToggle('allowed', 'example.org')
  assert.match(filteringActionTitle(false, false, 'example.org', 'domain', toggle), /manager session/)
  assert.match(filteringActionTitle(true, true, 'example.org', 'domain', toggle), /in progress/)
  assert.match(filteringActionTitle(true, false, '—', 'domain', toggle), /no domain/)
  assert.equal(filteringActionTitle(true, false, 'example.org', 'domain', toggle), `${toggle.description}. ${toggle.label}`)
})

test('query helpers normalize records, keys, timestamps, and latency values', () => {
  assert.deepEqual(queryRecord(null), {})
  assert.deepEqual(queryRecord(['invalid']), {})
  assert.equal(queryRecord({ name: 'example.org' }).name, 'example.org')
  assert.equal(queryEntryElapsed({ elapsedMs: '1.25' }), '1.25 ms')
  assert.equal(queryEntryElapsed({ elapsedMs: '', elapsed: 3 }), '3')
  assert.equal(queryEntryElapsed({}), null)
  assert.equal(queryEntryKey({ time: 1, question: { name: 'x', type: 'A' } }, 'dns'), 'dns|1|x|A||')
  assert.equal(queryTimestamp({ time: 'invalid' }).getTime(), 0)
  assert.equal(queryTimestamp({ time: 1_000 }).getTime(), 1_000)
  assert.equal(parseLatencyMilliseconds('500ns'), 0.0005)
  assert.equal(parseLatencyMilliseconds('2us'), 0.002)
  assert.equal(parseLatencyMilliseconds('3µs'), 0.003)
  assert.equal(parseLatencyMilliseconds('4ms'), 4)
  assert.equal(parseLatencyMilliseconds('0.5s'), 500)
  assert.equal(parseLatencyMilliseconds('bad'), null)
  assert.equal(queryLatencyMilliseconds({}), null)
  assert.equal(queryLatencyMilliseconds('2 ms'), 2)
  assert.equal(formatMilliseconds(0.42), '420 µs')
  assert.equal(formatMilliseconds(3.24), '3.2 ms')
  assert.equal(formatMilliseconds(1_250), '1.25 s')
  assert.equal(formatQueryLatency('bad'), 'bad')
  assert.equal(formatQueryLatency('2ms'), '2.0 ms')
})

test('incremental query-log pages merge by record key without duplicating retained entries', () => {
  const oldEntry = { time: 1_000, question: { name: 'old.example', type: 'A' } }
  const latestEntry = { time: 2_000, question: { name: 'new.example', type: 'AAAA' } }
  const merged = mergeQueryLogEntries([oldEntry], [oldEntry, latestEntry], 'dns')
  assert.equal(merged.length, 2)
  assert.equal(merged[0], oldEntry)
  assert.equal(merged[1], latestEntry)
  assert.deepEqual(mergeQueryLogEntries(merged, [], 'dns'), merged)
})

test('virtual table row lookup handles offsets and end boundary', () => {
  const offsets = [0, 44, 88, 132]
  assert.equal(rowIndexAtOffset(offsets, 0), 0)
  assert.equal(rowIndexAtOffset(offsets, 43), 0)
  assert.equal(rowIndexAtOffset(offsets, 44), 1)
  assert.equal(rowIndexAtOffset(offsets, 131), 2)
  assert.equal(rowIndexAtOffset(offsets, 132), 3)
})

test('query summaries rank values and map result reasons', () => {
  assert.deepEqual(
    topQueryValues([' z ', 'a', 'z', '—', '']),
    [
      { value: 'z', count: 2 },
      { value: 'a', count: 1 },
    ],
  )
  assert.equal(mostQueriedDomain([{ question: { name: 'x' } }, { question: { name: 'x' } }]), 'x')
  assert.equal(mostQueriedDomain([{}, { question: { name: '' } }]), '')
  assert.equal(queryUpstream({ upstream: 'dns.example' }), 'dns.example')
  assert.equal(queryUpstream({ upstream: ['one', 2, 'two'] }), 'one, two')
  assert.equal(queryUpstream({ upstream: { address: '192.0.2.53' } }), '192.0.2.53')
  assert.equal(queryUpstream({ upstream: null }), '')
  assert.deepEqual(queryResult('FilteredBlackList'), { label: 'Blocked', className: 'blocked' })
  assert.deepEqual(queryResult('RewriteRule'), { label: 'Rewritten', className: 'rewritten' })
  assert.deepEqual(queryResult('Cached'), { label: 'Cached', className: 'cached' })
  assert.deepEqual(queryResult('NotFilteredWhiteList'), { label: 'Allowed', className: 'allowed' })
  assert.deepEqual(queryResult('invalid_response'), { label: 'Error', className: 'error' })
  assert.deepEqual(queryResult(''), { label: 'Processed', className: 'processed' })
  const serverIds = ['server-1', 'server-6', 'server-10']
  const colors = serverIds.map((serverId) => serverColor(serverId, serverIds))
  assert.equal(new Set(colors).size, serverIds.length)
  const localeSortedIds = ['Z', 'a'].sort((left, right) => left.localeCompare(right))
  for (const [index, serverId] of localeSortedIds.entries()) {
    const hue = (220 + (index * 360) / localeSortedIds.length) % 360
    assert.equal(serverColor(serverId, localeSortedIds), `hsl(${hue} 68% 48%)`)
  }
})

test('browser preferences handle storage failures', () => {
  const originalWindow = globalThis.window
  globalThis.window = {
    localStorage: { getItem: () => 'dark' },
  }
  try {
    assert.equal(readTheme(), 'dark')
    globalThis.window.localStorage.getItem = () => 'unsupported'
    assert.equal(readTheme(), 'system')
    assert.equal(readCachedWriteToken().token, '')
    globalThis.window.localStorage.getItem = () =>
      JSON.stringify({ token: 'expired', expiresAt: Date.now() - 1 })
    let removed = false
    globalThis.window.localStorage.removeItem = () => {
      removed = true
    }
    assert.equal(readCachedWriteToken().token, '')
    assert.equal(removed, true)
  } finally {
    globalThis.window = originalWindow
  }
})

test('sidebar preference reads local storage and falls back to the legacy cookie', () => {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  let stored = 'true'
  let cookie = 'sidebar_state=false'
  globalThis.window = { localStorage: { getItem: () => stored } }
  globalThis.document = { get cookie() { return cookie } }
  try {
    assert.equal(readSidebarState(), true)
    stored = null
    assert.equal(readSidebarState(), false)
    cookie = 'other=value; sidebar_state=true'
    assert.equal(readSidebarState(), true)
    globalThis.window.localStorage.getItem = () => {
      throw new Error('Storage unavailable')
    }
    assert.equal(readSidebarState(), true)
  } finally {
    globalThis.window = originalWindow
    globalThis.document = originalDocument
  }
})

test('application renders initial logs, servers, and settings routes', () => {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  globalThis.window = {
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null },
    location: { hash: '' },
  }
  globalThis.document = { cookie: '' }
  try {
    for (const [hash, expected] of [
      ['', 'DNS requests'],
      ['#servers', 'Health, traffic, and query trends'],
      ['#settings', 'Manage AdGuard Home instances'],
    ]) {
      globalThis.window.location.hash = hash
      const html = renderToString(React.createElement(App))
      assert.ok(html.includes(expected), `Route ${hash || '#logs'} did not render expected content`)
    }
  } finally {
    globalThis.window = originalWindow
    globalThis.document = originalDocument
  }
})

test('ready query log, dashboard, and settings render populated configuration', () => {
  const originalWindow = globalThis.window
  const originalDocument = globalThis.document
  globalThis.window = {
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null },
    location: { hash: '' },
  }
  globalThis.document = { cookie: '' }
  const config = {
    schema_version: 1,
    query_log_retention_days: 45,
    servers: [
      {
        id: 'home-dns',
        name: 'Home DNS',
        url: 'https://dns.example',
        username: 'admin',
        password: '',
        password_configured: true,
        enabled: true,
      },
    ],
  }
  try {
    const logs = renderToString(
      React.createElement(QueryLogPage, {
        config,
        status: 'ready',
        error: '',
        hasManagerSession: false,
        onOpenSettings: () => {},
      }),
    )
    assert.ok(logs.includes('No recent DNS requests'))
    assert.ok(logs.includes('Home DNS'))

    const dashboard = renderToString(
      React.createElement(ServerDashboard, { config, status: 'ready', error: '', onOpenSettings: () => {} }),
    )
    assert.ok(dashboard.includes('DNS servers'))
    assert.ok(dashboard.includes('Home DNS'))
    assert.ok(dashboard.includes('0 of 1 servers loaded'))

    const settings = renderToString(
      React.createElement(SettingsPage, {
        config,
        savedConfig: config,
        status: 'ready',
        error: '',
        saveMessage: 'Saved',
        saving: false,
        managerToken: '',
        hasManagerSession: true,
        connecting: false,
        canPrune: true,
        pruningLogs: false,
        pruneMessage: 'Pruned 2 records',
        onManagerTokenChange: () => {},
        onConnect: () => {},
        onDisconnect: () => {},
        onRetentionChange: () => {},
        onPrune: () => {},
        onAdd: () => {},
        onUpdate: () => {},
        onRemove: () => {},
        onImport: () => {},
        onSave: () => {},
        onOpenSettings: () => {},
      }),
    )
    assert.ok(settings.includes('Clear saved password'))
    assert.ok(settings.includes('Pruned 2 records'))
    assert.ok(settings.includes('Saved'))
  } finally {
    globalThis.window = originalWindow
    globalThis.document = originalDocument
  }
})
