import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

function source(path, kind = ts.ScriptKind.TS) {
  return ts.createSourceFile(
    path,
    readFileSync(new URL(path, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    kind,
  )
}

const queryPage = source('../src/pages/QueryLogPage.tsx', ts.ScriptKind.TSX)
const queryLogHelpers = source('../src/models/queryLogs.ts')
const server = source('../server.ts')

function loadFunction(file, name, context = {}) {
  const node = file.statements.find((item) => ts.isFunctionDeclaration(item) && item.name.text === name)
  assert.ok(node, `Missing function ${name}`)
  const declaration = node.getText(file).replace(/^export\s+/, '')
  const javascript = ts.transpileModule(`${declaration}\n${name}`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText
  return runInNewContext(javascript, context)
}

const isRecord = loadFunction(server, 'isRecord')
const domainFilteringState = loadFunction(server, 'domainFilteringState', { isRecord })
const combinedFilteringState = loadFunction(server, 'combinedFilteringState')
const clientFilteringState = loadFunction(server, 'clientFilteringState', { isRecord })

test('domain action toggles between unblock and block based on current server checks', () => {
  const toggle = loadFunction(queryPage, 'domainToggle')
  const blocked = toggle('blocked', 'example.org')
  assert.equal(blocked.action, 'allow-domain')
  assert.match(blocked.label, /^Unblock example.org/)
  assert.equal(blocked.disabled, false)
  const allowed = toggle('allowed', 'example.org')
  assert.equal(allowed.action, 'block-domain')
  assert.match(allowed.label, /^Block example.org/)
  assert.equal(allowed.disabled, false)
  for (const state of ['unknown', undefined]) assert.equal(toggle(state, 'example.org').disabled, true)
  assert.match(toggle('mixed', 'example.org').description, /different rules/)
})

test('client action toggles between allow and block with unknown states disabled', () => {
  const toggle = loadFunction(queryPage, 'clientToggle')
  assert.equal(toggle('blocked', '192.0.2.1').action, 'allow-client')
  assert.equal(toggle('allowed', '192.0.2.1').action, 'block-client')
  assert.equal(toggle('blocked', '192.0.2.1').disabled, false)
  assert.equal(toggle('unknown', '192.0.2.1').disabled, true)
  assert.equal(toggle(undefined, '192.0.2.1').disabled, true)
})

test('only complete, matching server checks produce a single state', () => {
  assert.equal(combinedFilteringState(['blocked', 'blocked']), 'blocked')
  assert.equal(combinedFilteringState(['allowed', 'allowed']), 'allowed')
  assert.equal(combinedFilteringState(['blocked', 'allowed']), 'mixed')
  assert.equal(combinedFilteringState(['blocked', 'unknown']), 'unknown')
  assert.equal(combinedFilteringState([]), 'unknown')
})

test('current filtering reasons distinguish blocks, exceptions, rewrites and errors', () => {
  for (const reason of ['FilteredBlackList', 'FilteredBlockedService', 'FilteredSafeBrowsing', 'FilteredParental'])
    assert.equal(domainFilteringState({ reason }), 'blocked')
  for (const reason of ['NotFilteredWhiteList', 'NotFilteredNotFound', 'Rewrite', 'FilteredSafeSearch'])
    assert.equal(domainFilteringState({ reason }), 'allowed')
  for (const value of [
    null,
    {},
    { reason: 'NotFilteredError' },
    { reason: 'FilteredInvalid' },
    { reason: 'NewReason' },
  ])
    assert.equal(domainFilteringState(value), 'unknown')
})

test('server domain checks use live filtering API with bounded concurrency', async () => {
  let active = 0
  let maximum = 0
  const check = loadFunction(server, 'checkServerDomains', {
    domainFilteringState,
    getErrorMessage: loadFunction(server, 'getErrorMessage'),
    adGuardRequest: async (_server, path) => {
      assert.match(path, /^\/control\/filtering\/check_host\?name=/)
      active++
      maximum = Math.max(maximum, active)
      await Promise.resolve()
      active--
      return { reason: 'FilteredBlackList' }
    },
  })
  const domains = Array.from({ length: 12 }, (_, index) => `domain${index}.example`)
  const result = await check({ id: 'one', name: 'One' }, domains)
  assert.equal(result.states.size, 12)
  assert.ok(maximum <= 4)
  for (const domain of domains) assert.equal(result.states.get(domain), 'blocked')
})

test('offline servers stop scheduling checks and do not imply an allowed domain', async () => {
  let calls = 0
  const check = loadFunction(server, 'checkServerDomains', {
    domainFilteringState,
    getErrorMessage: loadFunction(server, 'getErrorMessage'),
    adGuardRequest: async () => {
      calls++
      throw new Error('Offline')
    },
  })
  const result = await check({ id: 'offline', name: 'Offline' }, Array(20).fill('example.org'))
  assert.ok(result.error)
  assert.ok(calls <= 4)
  assert.equal(result.states.size, 0)
})

test('client checks handle direct blocks, restrictive allowlists and network rules safely', async () => {
  const clients = ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4']
  const check = loadFunction(server, 'checkServerClients', {
    isRecord,
    clientFilteringState,
    URLSearchParams,
    getErrorMessage: loadFunction(server, 'getErrorMessage'),
    readAccessList: async () => ({ allowed_clients: ['192.0.2.2'] }),
    adGuardRequest: async (_server, path) => {
      assert.match(path, /^\/control\/clients\/find\?ip0=192.0.2.1/)
      return [
        { '192.0.2.1': { disallowed: true, disallowed_rule: '192.0.2.1' } },
        { '192.0.2.2': { disallowed: false, disallowed_rule: '' } },
        { '192.0.2.3': { disallowed: true, disallowed_rule: '' } },
        { '192.0.2.4': { disallowed: true, disallowed_rule: '192.0.2.0/24' } },
      ]
    },
  })
  const result = await check({ id: 'one', name: 'One' }, clients)
  assert.equal(result.error, undefined)
  assert.equal(result.states.get(clients[0]), 'blocked')
  assert.equal(result.states.get(clients[1]), 'allowed')
  assert.equal(result.states.get(clients[2]), 'blocked')
  assert.equal(result.states.get(clients[3]), 'unknown')
})

test('client checks never offer an ineffective block for network-granted access', async () => {
  const client = '192.0.2.1'
  const check = loadFunction(server, 'checkServerClients', {
    isRecord,
    clientFilteringState,
    URLSearchParams,
    getErrorMessage: loadFunction(server, 'getErrorMessage'),
    readAccessList: async () => ({ allowed_clients: ['192.0.2.0/24'] }),
    adGuardRequest: async () => [{ [client]: { disallowed: false, disallowed_rule: '' } }],
  })
  assert.equal((await check({ id: 'one', name: 'One' }, [client])).states.get(client), 'unknown')
})

test('status response excludes disabled servers and keeps offline checks unknown', async () => {
  const enabled = [
    { id: 'one', enabled: true },
    { id: 'offline', enabled: true },
  ]
  const check = loadFunction(server, 'filteringStatusResponse', {
    isRecord,
    managerAuthorizationError: () => null,
    normalizeDomain: loadFunction(server, 'normalizeDomain', { URL }),
    normalizeClient: loadFunction(server, 'normalizeClient'),
    combinedFilteringState,
    configPath: '/tmp/config.yml',
    readConfig: async () => ({ servers: [...enabled, { id: 'disabled', enabled: false }] }),
    checkServerDomains: async (item, domains) => {
      assert.ok(item.enabled)
      return { ...item, states: new Map(item.id === 'offline' ? [] : domains.map((domain) => [domain, 'blocked'])) }
    },
    checkServerClients: async (item) => ({ ...item, states: new Map([['192.0.2.1', 'allowed']]) }),
    json: (value, status = 200) => ({ value, status }),
    logger: { error: () => assert.fail('Unexpected server error') },
  })
  const result = await check({ json: async () => ({ domains: ['EXAMPLE.ORG.'], clients: ['192.0.2.1'] }) }, 'test')
  assert.equal(result.status, 200)
  assert.equal(result.value.domains[0].domain, 'EXAMPLE.ORG.')
  assert.equal(result.value.domains[0].state, 'unknown')
  assert.equal(result.value.domains[0].servers.length, 2)
  assert.equal(result.value.clients[0].state, 'allowed')
  for (const body of [{ domains: Array(101).fill('example.org') }, { domains: [42] }, { domains: [], clients: [42] }])
    assert.equal((await check({ json: async () => body }, 'test')).status, 400)
})

test('unblocking adds an important exception for filter-list blocks and blocking reverses it', () => {
  const update = loadFunction(server, 'updateDomainRules')
  const original = ['||other.example^', '||example.org^']
  const allowed = update(original, 'example.org', 'allow-domain')
  assert.equal(JSON.stringify(allowed), JSON.stringify(['||other.example^', '@@||example.org^$important']))
  const blocked = update(allowed, 'example.org', 'block-domain')
  assert.equal(JSON.stringify(blocked), JSON.stringify(original))
})

test('blocking removes an existing non-important allow rule', () => {
  const update = loadFunction(server, 'updateDomainRules')
  const original = ['||other.example^', '@@||example.org^']
  const blocked = update(original, 'example.org', 'block-domain')
  assert.equal(JSON.stringify(blocked), JSON.stringify(['||other.example^', '||example.org^']))
})

function renderActions(domainState, clientState) {
  const page = queryPage.statements.find((node) => ts.isFunctionDeclaration(node) && node.name.text === 'QueryLogPage')
  const stateNames = page.body.statements.flatMap((statement) => {
    if (!ts.isVariableStatement(statement)) return []
    return statement.declarationList.declarations.flatMap((declaration) => {
      if (
        ts.isCallExpression(declaration.initializer) &&
        declaration.initializer.expression.getText(queryPage) === 'useState'
      )
        return declaration.name.elements[0].name.text
      return []
    })
  })
  const item = { client: '192.0.2.1', question: { name: 'example.org', type: 'A' }, reason: 'FilteredBlackList' }
  const states = {
    sources: [{ id: 'one', name: 'One', status: 'online', entries: [item] }],
    domainStatuses: { 'example.org': { state: domainState } },
    clientStatuses: { '192.0.2.1': { state: clientState } },
  }
  let stateIndex = 0
  const context = {
    React: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
    QueryLogSkeleton: () => null,
    QueryLogStatusMessages: () => null,
    QueryLogConfigState: () => null,
    LoadingStatus: () => null,
    useState: (initial) => [states[stateNames[stateIndex++]] ?? initial, () => {}],
    useRef: (current) => ({ current }),
    useMemo: (callback) => callback(),
    useCallback: (callback) => callback,
    useDeferredValue: (value) => value,
    useEffect: () => {},
    useQueryLogController: () => ({
      sources: states.sources,
      lastUpdated: null,
      loading: false,
      fetchError: '',
      newEntryKeys: new Map(),
      resetQueryLogFeed: () => {},
      loadOlderLogs: () => {},
      initialLoading: false,
    }),
    useFilteringController: () => ({
      domainStatuses: states.domainStatuses,
      clientStatuses: states.clientStatuses,
      ruleSyncing: false,
      ruleMessage: '',
      ruleCheckError: '',
      runFilteringAction: () => {},
    }),
    startTransition: (callback) => callback(),
    queryLogPollIntervalMs: 1_000,
    queryLogPageSize: 50,
    queryEntryKey: () => 'record-one',
    queryEntryElapsed: () => '',
    queryTimestamp: () => new Date('2026-10-03T00:00:00Z'),
  }
  for (const name of [
    'domainToggle',
    'clientToggle',
    'filteringActionTitle',
    'compareFilteringTargets',
    'queryRecord',
    'queryResult',
    'queryLogEmptyState',
    'queryLogFeedState',
    'queryLogRecordCountLabel',
    'rowIndexAtOffset',
    'checkedStatusTitle',
    'querySourceClass',
    'querySourceLabel',
    'serverColor',
  ])
    context[name] = loadFunction(
      ['queryRecord', 'queryResult', 'serverColor'].includes(name) ? queryLogHelpers : queryPage,
      name,
    )
  const iconImport = queryPage.statements.find(
    (node) => ts.isImportDeclaration(node) && node.moduleSpecifier.text === 'lucide-react',
  )
  for (const icon of iconImport.importClause.namedBindings.elements) context[icon.name.text] = icon.name.text
  context.renderQueryLogResults = loadFunction(queryPage, 'renderQueryLogResults', context)
  const render = loadFunction(queryPage, 'QueryLogPage', context)
  const tree = render({
    config: { servers: [{ id: 'one', name: 'One', enabled: true }], query_log_retention_days: 30 },
    status: 'ready',
    error: '',
    hasManagerSession: true,
    onOpenSettings: () => {},
  })
  function descendants(node) {
    if (Array.isArray(node)) return node.flatMap(descendants)
    if (!node || typeof node !== 'object') return []
    return [node, ...descendants(node.children)]
  }
  const cell = descendants(tree).find((node) => node.props['data-label'] === 'Action')
  assert.ok(cell)
  return descendants(cell).filter((node) => node.type === 'button')
}

test('matching server states render exactly two toggles with no overflow menu', () => {
  for (const [domainState, clientState, labels] of [
    ['blocked', 'allowed', ['Unblock example.org', 'Block client 192.0.2.1']],
    ['allowed', 'blocked', ['Block example.org', 'Allow client 192.0.2.1']],
  ]) {
    const buttons = renderActions(domainState, clientState)
    assert.equal(buttons.length, 2)
    for (let index = 0; index < buttons.length; index++) {
      assert.ok(buttons[index].props['aria-label'].startsWith(labels[index]))
      assert.equal(buttons[index].props.disabled, false)
      assert.equal(buttons[index].props['aria-haspopup'], undefined)
    }
  }
})

test('mixed states keep both choices visible; unavailable states disable toggles', () => {
  assert.equal(renderActions('mixed', 'mixed').length, 4)
  const buttons = renderActions('unknown', 'unknown')
  assert.equal(buttons.length, 2)
  for (const button of buttons) assert.equal(button.props.disabled, true)
})
