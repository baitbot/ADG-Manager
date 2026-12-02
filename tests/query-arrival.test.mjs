import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const app = ts.createSourceFile(
  'QueryLogPage.tsx',
  ['../src/controllers/useQueryLogController.ts', '../src/models/queryLogFeed.ts', '../src/pages/QueryLogPage.tsx']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
    .join('\n'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)
const duration = app.statements
  .filter(ts.isVariableStatement)
  .flatMap((statement) => [...statement.declarationList.declarations])
  .find((declaration) => declaration.name.getText(app) === 'queryArrivalDurationMs')
const queryArrivalDurationMs = Number(duration.initializer.getText(app).replaceAll('_', ''))
const highlightLimit = app.statements
  .filter(ts.isVariableStatement)
  .flatMap((statement) => [...statement.declarationList.declarations])
  .find((declaration) => declaration.name.getText(app) === 'queryArrivalHighlightLimit')
const queryArrivalHighlightLimit = Number(highlightLimit.initializer.getText(app))

function evaluate(text, context) {
  return runInNewContext(
    ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    context,
  )
}

function remember(context) {
  const node = app.statements.find(
    (item) => ts.isFunctionDeclaration(item) && item.name.text === 'rememberQueryLogEntries',
  )
  return evaluate(`${node.getText(app)}\nrememberQueryLogEntries`, context)
}

test('only new online entries receive arrival timestamps, without extending earlier highlights', () => {
  let now = 0
  let arrivals = new Map()
  const known = new Map()
  const track = remember({
    Date: { now: () => now },
    queryArrivalHighlightLimit,
    queryEntryKey: (entry, id) => `${id}:${entry}`,
  })
  const update = (callback) => {
    arrivals = callback(arrivals)
  }
  track({ id: 'one', status: 'online', entries: ['old'] }, known, update)
  assert.equal(arrivals.size, 0)
  track({ id: 'one', status: 'online', entries: ['first', 'old'] }, known, update)
  assert.equal(arrivals.get('one:first'), 0)
  now = 1_000
  track({ id: 'one', status: 'online', entries: ['second', 'first', 'old'] }, known, update)
  assert.equal(arrivals.get('one:first'), 0)
  assert.equal(arrivals.get('one:second'), 1_000)
  assert.equal(arrivals.size, 2)
  now = 1_500
  track({ id: 'one', status: 'offline', entries: ['offline-entry'] }, known, update)
  assert.equal(arrivals.size, 2)
})

test('each highlight expires independently during continuous arrivals', () => {
  let effect
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(app) === 'useEffect' &&
      node.arguments[0].getText(app).includes('const nextExpiry =')
    )
      effect = node.arguments[0]
    ts.forEachChild(node, visit)
  }
  visit(app)
  assert.ok(effect)
  let now = 1_000
  let arrivals = new Map([
    ['first', 0],
    ['second', 1_000],
  ])
  let pending
  const runEffect = () =>
    evaluate(`(${effect.getText(app)})`, {
      newEntryKeys: arrivals,
      queryArrivalDurationMs,
      Date: { now: () => now },
      setNewEntryKeys: (callback) => {
        arrivals = callback(arrivals)
      },
      window: {
        setTimeout: (callback, delay) => {
          pending = { callback, delay }
          return 1
        },
        clearTimeout: () => {},
      },
    })()
  runEffect()
  assert.equal(pending.delay, queryArrivalDurationMs - now)
  now = queryArrivalDurationMs
  pending.callback()
  assert.equal(arrivals.has('first'), false)
  assert.equal(arrivals.has('second'), true)
  runEffect()
  assert.equal(pending.delay, 1_000)
  now += pending.delay
  pending.callback()
  assert.equal(arrivals.size, 0)
  assert.equal(runEffect(), undefined)
})

test('large retained histories do not replay arrival highlights on unchanged polls', () => {
  let arrivals = new Map()
  const known = new Map()
  const track = remember({
    Date: { now: () => 100 },
    queryArrivalHighlightLimit,
    queryEntryKey: (entry, id) => `${id}:${entry}`,
  })
  const result = { id: 'one', status: 'online', entries: Array.from({ length: 1_200 }, (_, index) => index) }
  const update = (callback) => {
    arrivals = callback(arrivals)
  }
  track(result, known, update)
  track(result, known, update)
  track(result, known, update)
  assert.equal(arrivals.size, 0)
  result.entries.unshift('new')
  track(result, known, update)
  assert.equal(arrivals.size, 1)
  assert.equal(arrivals.has('one:new'), true)
})

test('arrival highlighting is capped during large log bursts', () => {
  let arrivals = new Map()
  const known = new Map()
  const track = remember({
    Date: { now: () => 100 },
    queryArrivalHighlightLimit,
    queryEntryKey: (entry, id) => `${id}:${entry}`,
  })
  const update = (callback) => {
    arrivals = callback(arrivals)
  }
  track({ id: 'one', status: 'online', entries: ['existing'] }, known, update)
  track(
    { id: 'one', status: 'online', entries: Array.from({ length: 80 }, (_, index) => `new-${index}`) },
    known,
    update,
  )
  assert.equal(arrivals.size, queryArrivalHighlightLimit)
})

test('animation duration matches expiry and reduced motion uses a static highlight', () => {
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')
  const animation = css.match(/\.log-row-new\s*\{\s*animation: query-arrival ([\d.]+)s ([^;]+);/)
  assert.ok(animation)
  assert.equal(Number(animation[1]) * 1_000, queryArrivalDurationMs)
  assert.doesNotMatch(animation[2], /both|forwards/)
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.log-row-new\s*\{\s*animation: none;/)
})

test('query-log totals update even when incremental polls contain no entries', () => {
  const names = [
    'hasSameMetadata',
    'hasUnchangedIncrementalResult',
    'mergeSourceEntries',
    'hasUnchangedEntries',
    'mergeQueryLogSource',
    'mergeQueryLogEntries',
  ]
  const functions = app.statements.filter((item) => ts.isFunctionDeclaration(item) && names.includes(item.name.text))
  const merge = evaluate(
    `${functions.map((item) => item.getText(app).replace(/^export /, '')).join('\n')}\nmergeQueryLogSource`,
    {
      queryEntryKey: (entry, id) => `${id}:${entry.time}`,
    },
  )
  const current = [{ id: 'one', name: 'DNS', status: 'online', entries: [{ time: 1 }], total: 1200 }]
  const unchanged = { id: 'one', name: 'DNS', status: 'online', entries: [], total: 1200, incremental: true }
  assert.equal(merge(current, unchanged), current)
  const updated = merge(current, { ...unchanged, total: 1000 })
  assert.equal(updated[0].total, 1000)
  assert.equal(updated[0].entries.length, 1)
  assert.equal(merge(updated, { ...unchanged, total: undefined })[0].total, 1000)
})

test('failed API reads preserve loaded rows but authoritative empty offline caches clear them', () => {
  const names = [
    'hasSameMetadata',
    'hasUnchangedIncrementalResult',
    'mergeSourceEntries',
    'hasUnchangedEntries',
    'mergeQueryLogSource',
    'mergeQueryLogEntries',
  ]
  const functions = app.statements.filter((item) => ts.isFunctionDeclaration(item) && names.includes(item.name.text))
  const merge = evaluate(
    `${functions.map((item) => item.getText(app).replace(/^export /, '')).join('\n')}\nmergeQueryLogSource`,
    { queryEntryKey: (entry, id) => `${id}:${entry.time}` },
  )
  const current = [{ id: 'one', name: 'DNS', status: 'online', entries: [{ time: 1 }], total: 1 }]
  const offline = merge(current, { id: 'one', name: 'DNS', status: 'offline', entries: [], readFailed: true })
  assert.equal(offline[0].entries.length, 1)
  assert.equal(offline[0].total, 1)
  assert.equal(offline[0].status, 'offline')

  const emptyCache = merge(current, { id: 'one', name: 'DNS', status: 'offline', entries: [], total: 0, paged: true })
  assert.equal(emptyCache[0].total, 0)
  assert.equal(emptyCache[0].entries.length, 0)

  const twoRows = [{ ...current[0], entries: [{ time: 1 }, { time: 2 }], total: 2 }]
  const partialPrune = merge(twoRows, {
    id: 'one',
    name: 'DNS',
    status: 'offline',
    entries: [{ time: 2 }],
    total: 1,
    paged: true,
  })
  assert.equal(partialPrune[0].total, 1)
  assert.equal(partialPrune[0].entries.length, 1)

  const withCache = merge(current, {
    id: 'one',
    name: 'DNS',
    status: 'offline',
    entries: [{ time: 2 }],
    total: 2,
  })
  assert.deepEqual(withCache[0].entries, [{ time: 2 }])
})

test('older query-log pages preserve totals rather than counting loaded rows', () => {
  const names = ['appendOlderQueryLogPages', 'mergeQueryLogEntries', 'retainQueryLogs']
  const functions = app.statements.filter((item) => ts.isFunctionDeclaration(item) && names.includes(item.name.text))
  const append = evaluate(
    `${functions.map((item) => item.getText(app).replace(/^export /, '')).join('\n')}\nappendOlderQueryLogPages`,
    {
      queryEntryKey: (entry, id) => `${id}:${entry.time}`,
      queryTimestamp: (entry) => new Date(entry.time),
    },
  )
  const current = [{ id: 'one', entries: [{ time: 2 }], total: 1200 }]
  const updated = append(current, [{ id: 'one', entries: [{ time: 1 }], total: 1201 }])
  assert.equal(updated[0].entries.length, 2)
  assert.equal(updated[0].total, 1201)
  const emptyPage = append(updated, [{ id: 'one', entries: [], total: 1202 }])
  assert.equal(emptyPage[0].entries.length, 2)
  assert.equal(emptyPage[0].total, 1202)
})

test('query-log count labels preserve total, loaded, and filtered counts', () => {
  const node = app.statements.find(
    (item) => ts.isFunctionDeclaration(item) && item.name.text === 'queryLogRecordCountLabel',
  )
  const label = evaluate(`${node.getText(app)}\nqueryLogRecordCountLabel`, {})
  assert.equal(label(1200, 500, 500, false), '1200 records · 500 loaded')
  assert.equal(label(1200, 1200, 1200, false), '1200 records')
  assert.equal(label(1200, 500, 5, true), '1200 records · 5 matching loaded')
  assert.equal(label(1200, 500, 0, true), '1200 records · 0 matching loaded')
  assert.equal(label(0, 0, 0, false), '0 records')
})
