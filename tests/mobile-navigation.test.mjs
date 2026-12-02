import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const app = ts.createSourceFile(
  'App.tsx',
  readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)
const queryPage = ts.createSourceFile(
  'QueryLogPage.tsx',
  readFileSync(new URL('../src/pages/QueryLogPage.tsx', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)

function loadEffect(marker, context, source = app) {
  let effect
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useEffect' &&
      node.arguments[0].getText(source).includes(marker)
    )
      effect = node.arguments[0]
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(effect, `Missing effect: ${marker}`)
  return runInNewContext(
    ts.transpileModule(`(${effect.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    context,
  )
}

function loadNavigationSidebar(context) {
  const sidebar = app.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name.text === 'NavigationSidebar',
  )
  assert.ok(sidebar, 'Missing NavigationSidebar')
  return runInNewContext(
    ts.transpileModule(`${sidebar.getText(app)}\nNavigationSidebar`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText,
    {
      React: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
      useRef: () => context.dialogRef,
      useEffect: () => {},
    },
  )
}

function navigationContext(overrides = {}) {
  const document = { body: { style: { overflow: 'auto' } }, activeElement: null }
  class Element {
    focus() {
      document.activeElement = this
    }
  }
  const trigger = new Element()
  const buttons = Array.from({ length: 5 }, () => new Element())
  trigger.focus()
  const listeners = new Map()
  const context = {
    document,
    HTMLElement: Element,
    isMobile: true,
    open: true,
    dialogRef: {
      current: {
        open: false,
        showModal() {
          this.open = true
        },
        close() {
          this.open = false
        },
        querySelector: () => buttons[1],
      },
    },
    window: {
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: (name, callback) => {
        assert.equal(listeners.get(name), callback)
        listeners.delete(name)
      },
    },
    ...overrides,
  }
  return { context, buttons, trigger, listeners }
}

test('mobile navigation opens a native modal, locks scrolling, and restores focus on close', () => {
  const { context, buttons, trigger, listeners } = navigationContext()
  const cleanup = loadEffect('const dialog = dialogRef.current', context)()
  assert.equal(context.dialogRef.current.open, true)
  assert.equal(context.document.body.style.overflow, 'hidden')
  assert.equal(context.document.activeElement, buttons[1])
  assert.equal(listeners.size, 0)
  cleanup()
  assert.equal(context.dialogRef.current.open, false)
  assert.equal(context.document.body.style.overflow, 'auto')
  assert.equal(context.document.activeElement, trigger)
  assert.equal(listeners.size, 0)
})

test('closed and desktop navigation do not lock scrolling or change focus', () => {
  for (const overrides of [{ isMobile: false }, { open: false }, { dialogRef: { current: null } }]) {
    const { context, trigger, listeners } = navigationContext(overrides)
    assert.equal(loadEffect('const dialog = dialogRef.current', context)(), undefined)
    assert.equal(context.document.body.style.overflow, 'auto')
    assert.equal(context.document.activeElement, trigger)
    assert.equal(listeners.size, 0)
  }
})

test('mobile navigation uses a native dialog and closes on cancel or the scrim', () => {
  const { context } = navigationContext()
  let closes = 0
  const render = loadNavigationSidebar(context)
  const tree = render({
    isMobile: true,
    open: true,
    collapsed: false,
    onClose: () => closes++,
    children: 'Navigation',
  })
  assert.equal(tree.type, 'dialog')
  assert.equal(tree.props['aria-label'], 'Main navigation')
  assert.equal(tree.children[1].type, 'aside')
  assert.equal(tree.children[1].props.id, 'main-navigation')
  assert.equal(tree.children[1].props.role, undefined)
  let prevented = false
  tree.props.onCancel({
    preventDefault: () => {
      prevented = true
    },
  })
  assert.equal(prevented, true)
  assert.equal(closes, 1)
  assert.equal(tree.children[0].type, 'button')
  assert.equal(tree.children[0].props.tabIndex, -1)
  tree.children[0].props.onClick()
  assert.equal(closes, 2)
})

test('desktop navigation keeps its aside without dialog semantics', () => {
  const { context } = navigationContext()
  const render = loadNavigationSidebar(context)
  const tree = render({ isMobile: false, open: false, collapsed: true, onClose: () => {}, children: 'Navigation' })
  assert.equal(tree.type, 'aside')
  assert.equal(tree.props.role, undefined)
  assert.match(tree.props.className, /sidebar-collapsed/)
  assert.equal(tree.children[0], 'Navigation')
})

test('crossing the mobile breakpoint closes the drawer and removes its media listener on cleanup', () => {
  let listener
  let mobile
  let open = true
  const media = {
    addEventListener: (name, callback) => {
      assert.equal(name, 'change')
      listener = callback
    },
    removeEventListener: (name, callback) => {
      assert.equal(name, 'change')
      assert.equal(callback, listener)
      listener = null
    },
  }
  const cleanup = loadEffect('window.matchMedia(mobileNavigationQuery)', {
    mobileNavigationQuery: '(max-width: 767px)',
    window: {
      matchMedia: (query) => {
        assert.equal(query, '(max-width: 767px)')
        return media
      },
    },
    setIsMobile: (value) => {
      mobile = value
    },
    setMobileSidebarOpen: (value) => {
      open = value
    },
  })()
  listener({ matches: false })
  assert.equal(mobile, false)
  assert.equal(open, false)
  open = true
  listener({ matches: true })
  assert.equal(mobile, true)
  assert.equal(open, false)
  cleanup()
  assert.equal(listener, null)
})

test('query details use a native modal, lock scrolling, and restore focus to the details trigger', () => {
  const { context, trigger, buttons } = navigationContext()
  let modalOpen = false
  const dialog = {
    showModal: () => {
      modalOpen = true
      buttons[0].focus()
    },
    close: () => {
      modalOpen = false
    },
  }
  const cleanup = loadEffect(
    'const dialog = detailsDialogRef.current',
    {
      ...context,
      detailsRow: {},
      detailsDialogRef: { current: dialog },
    },
    queryPage,
  )()
  assert.equal(modalOpen, true)
  assert.equal(context.document.body.style.overflow, 'hidden')
  assert.equal(context.document.activeElement, buttons[0])
  cleanup()
  assert.equal(modalOpen, false)
  assert.equal(context.document.body.style.overflow, 'auto')
  assert.equal(context.document.activeElement, trigger)
})
