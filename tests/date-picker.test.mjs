import assert from 'node:assert/strict'
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import test from 'node:test'
import { DatePicker } from '../src/components/DatePicker.tsx'

test('custom date picker supports calendar selection, keyboard navigation, clearing, and dismissal', async () => {
  const browser = new Window({ url: 'http://localhost/' })
  const globals = {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    PointerEvent: browser.PointerEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const restore = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, globals)
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  const changes = []
  function Harness({ initialValue }) {
    const [value, setValue] = useState(initialValue)
    return React.createElement(DatePicker, {
      label: 'From date',
      value,
      onChange: (next) => {
        changes.push(next)
        setValue(next)
      },
    })
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const render = async (value) =>
    act(async () => {
      root.render(React.createElement(Harness, { key: value, initialValue: value }))
      await flush()
    })
  const open = async () =>
    act(async () => {
      const trigger = host.querySelector('button')
      trigger.focus()
      trigger.click()
      await flush()
    })
  const click = async (selector) =>
    act(async () => {
      const button = browser.document.querySelector(selector)
      assert.ok(button, `Missing button: ${selector}`)
      button.click()
      await flush()
    })
  const key = async (name) =>
    act(async () => {
      browser.document.activeElement.dispatchEvent(new browser.KeyboardEvent('keydown', { key: name, bubbles: true }))
      await flush()
    })
  const dialog = () => browser.document.querySelector('.date-picker-dialog')
  const focusedDate = () => browser.document.activeElement.dataset.date

  try {
    await render('2026-10-04')
    await open()
    assert.equal(dialog().open, true)
    assert.equal(host.querySelector('dialog'), null, 'Calendar must escape the clipped log panel through a portal')
    assert.equal(host.querySelector('button').getAttribute('aria-expanded'), 'true')
    assert.equal(focusedDate(), '2026-10-04')
    assert.equal(browser.document.activeElement.getAttribute('aria-pressed'), 'true')
    assert.equal(dialog().querySelectorAll('.date-picker-day[tabindex="0"]').length, 1)
    await key('ArrowRight')
    assert.equal(focusedDate(), '2026-10-05')
    await key('PageDown')
    assert.equal(focusedDate(), '2026-11-05')
    await key('Home')
    assert.equal(focusedDate(), '2026-11-01')
    await key('End')
    assert.equal(focusedDate(), '2026-11-07')
    await key('PageUp')
    await key('ArrowUp')
    assert.equal(focusedDate(), '2026-09-30')
    await click('[aria-label="Next month"]')
    assert.equal(focusedDate(), '2026-10-30')
    await click('[data-date="2026-10-06"]')
    assert.equal(host.querySelector('input').value, '2026-10-06')
    assert.equal(dialog(), null)
    assert.equal(browser.document.activeElement, host.querySelector('button'))
    assert.deepEqual(changes, ['2026-10-06'])

    await render('2024-01-31')
    await open()
    await key('PageDown')
    assert.equal(focusedDate(), '2024-02-29')
    await act(async () => {
      dialog().dispatchEvent(new browser.Event('cancel', { cancelable: true }))
      await flush()
    })
    assert.equal(dialog(), null)
    assert.equal(host.querySelector('input').value, '2024-01-31')

    await open()
    await click('.date-picker-footer button:nth-child(2)')
    assert.equal(host.querySelector('input').value, '')
    assert.equal(dialog(), null)
    await open()
    await click('.date-picker-footer button:first-child')
    const today = new Date()
    const todayValue = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    assert.equal(host.querySelector('input').value, todayValue)

    await render('1970-01-01')
    await open()
    assert.equal(dialog().querySelector('[aria-label="Previous month"]').disabled, true)
    await key('ArrowLeft')
    assert.equal(focusedDate(), '1970-01-01')
    await act(async () => {
      dialog().dispatchEvent(new browser.PointerEvent('pointerdown', { clientX: -1, clientY: -1, bubbles: true }))
      await flush()
    })
    assert.equal(dialog(), null)

    await render('9999-12-31')
    await open()
    assert.equal(dialog().querySelector('[aria-label="Next month"]').disabled, true)
    await key('ArrowRight')
    assert.equal(focusedDate(), '9999-12-31')
    await click('.date-picker-footer button:last-child')
    assert.equal(host.querySelector('input').value, '9999-12-31')
    assert.equal(dialog(), null)
  } finally {
    await act(async () => root.unmount())
    browser.happyDOM.abort()
    for (const [name, descriptor] of restore) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  }
})
