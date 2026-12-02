import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Exercise these functions without starting the API or mounting the React app.
const app = ts.createSourceFile(
  'App.tsx',
  ['../src/models/manager.ts', '../src/controllers/useManagerController.ts']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
    .join('\n'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)
const server = ts.createSourceFile(
  'server.ts',
  readFileSync(new URL('../server.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
)

function evaluate(source, context) {
  const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return runInNewContext(javascript, context)
}

function loadFunction(file, name, context = {}) {
  const node = file.statements.find((item) => ts.isFunctionDeclaration(item) && item.name.text === name)
  assert.ok(node, `Missing function ${name}`)
  return evaluate(`${node.getText(file).replace(/^export\s+/, '')}\n${name}`, context)
}

test('cached tokens keep their expiry even during the final 30 minutes', () => {
  const now = 1_000_000
  for (const version of [undefined, 2]) {
    const cached = { version, token: 'test-token', expiresAt: now + 60_000 }
    const read = loadFunction(app, 'readCachedWriteToken', {
      writeTokenKey: 'test-key',
      Date: { now: () => now },
      window: {
        localStorage: { getItem: () => JSON.stringify(cached), setItem: () => assert.fail('Expiry must not renew') },
      },
    })
    assert.equal(read().expiresAt, cached.expiresAt)
    assert.equal(read().expiresAt, cached.expiresAt)
  }
})

test('expired cached tokens are removed', () => {
  let removed = false
  const read = loadFunction(app, 'readCachedWriteToken', {
    writeTokenKey: 'test-key',
    Date: { now: () => 100 },
    window: {
      localStorage: {
        getItem: () => JSON.stringify({ version: 2, token: 'test', expiresAt: 100 }),
        removeItem: () => {
          removed = true
        },
      },
    },
  })
  assert.equal(read().token, '')
  assert.equal(removed, true)
})

test('60-day expiry schedules bounded timers and expires only at the deadline', () => {
  const callbacks = []
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(app) === 'useEffect' &&
      node.arguments[0].getText(app).includes('const expireSession =')
    )
      callbacks.push(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(app)
  assert.equal(callbacks.length, 1)
  let now = 0
  let pending
  let expired = false
  let configReset = false
  let configStatus = ''
  const deadline = 60 * 24 * 60 * 60 * 1_000
  const effect = evaluate(`(${callbacks[0].getText(app)})`, {
    hasManagerSession: true,
    sessionExpiresAt: deadline,
    Date: { now: () => now },
    setHasManagerSession: (value) => {
      expired = !value
    },
    setSessionExpiresAt: () => {},
    setConfig: (config) => {
      configReset = config.servers.length === 0
    },
    setConfigError: () => {},
    setConfigStatus: (status) => {
      configStatus = status
    },
    emptyConfig: { servers: [] },
    window: {
      setTimeout: (callback, delay) => {
        pending = { callback, delay }
        return 1
      },
      clearTimeout: () => {},
    },
  })
  const cleanup = effect()
  while (!expired) {
    assert.ok(pending.delay > 0 && pending.delay <= 2_147_483_647)
    now += pending.delay
    assert.ok(now <= deadline)
    pending.callback()
  }
  assert.equal(now, deadline)
  assert.equal(configReset, true)
  assert.equal(configStatus, 'needs-token')
  cleanup()
})

test('allowing a client preserves an unrestricted empty allowlist', () => {
  const update = loadFunction(server, 'updateClientAccess')
  const original = {
    allowed_clients: [],
    disallowed_clients: ['192.0.2.1', '192.0.2.2'],
    blocked_hosts: ['example.org'],
  }
  const result = update(original, '192.0.2.1', 'allow-client')
  assert.equal(JSON.stringify(result), JSON.stringify({ ...original, disallowed_clients: ['192.0.2.2'] }))
  assert.equal(original.disallowed_clients.length, 2)
})

test('allowing a client extends an existing restrictive allowlist', () => {
  const update = loadFunction(server, 'updateClientAccess')
  const original = { allowed_clients: ['192.0.2.2'], disallowed_clients: ['192.0.2.1'] }
  const result = update(original, '192.0.2.1', 'allow-client')
  assert.equal(JSON.stringify(result.allowed_clients), JSON.stringify(['192.0.2.2', '192.0.2.1']))
  assert.equal(result.disallowed_clients.length, 0)
})
