import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Window } from 'happy-dom'
import { useFilteringController } from '../src/controllers/useFilteringController.ts'

test('typed filtering targets preserve pending checks and poll the latest targets', async () => {
  const browser = new Window({ url: 'http://localhost' })
  const keys = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT']
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  let poll
  browser.setInterval = (callback) => {
    poll = callback
    return 1
  }
  browser.clearInterval = () => {
    poll = undefined
  }
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (input, options) => {
    assert.equal(input, '/api/filtering/status')
    assert.equal(new Headers(options.headers).get('X-Manager-Request'), '1')
    return new Promise((resolve) =>
      requests.push({ targets: JSON.parse(options.body), signal: options.signal, resolve }),
    )
  }
  const options = {
    config: { schema_version: 1, query_log_retention_days: 30, servers: [{ id: 'dns', enabled: true }] },
    status: 'ready',
    hasManagerSession: true,
  }
  let controller
  function Harness({ targets }) {
    controller = useFilteringController(options, targets)
    return null
  }
  const host = browser.document.createElement('div')
  browser.document.body.append(host)
  const root = createRoot(host)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const render = async (targets) =>
    act(async () => {
      root.render(React.createElement(Harness, { targets }))
      await flush()
    })
  const complete = async (request) =>
    act(async () => {
      request.resolve(
        Response.json({
          domains: request.targets.domains.map((domain) => ({ domain, state: 'allowed', servers: [] })),
          clients: request.targets.clients.map((client) => ({ client, state: 'allowed', servers: [] })),
        }),
      )
      await flush()
      await flush()
    })
  const first = { domains: ['first.example'], clients: ['192.0.2.1'] }
  const latest = { domains: ['first.example', 'second.example'], clients: ['192.0.2.1', '192.0.2.2'] }
  try {
    await render(first)
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].targets, first)
    await render(latest)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].signal.aborted, false)
    await complete(requests[0])
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[1].targets, { domains: ['second.example'], clients: ['192.0.2.2'] })
    await render({ clients: [...latest.clients], domains: [...latest.domains] })
    await complete(requests[1])
    assert.equal(requests.length, 2)
    assert.equal(controller.ruleCheckError, '')
    assert.equal(controller.domainStatuses['second.example'].state, 'allowed')
    assert.equal(controller.clientStatuses['192.0.2.2'].state, 'allowed')
    await act(async () => {
      poll()
      await flush()
    })
    assert.equal(requests.length, 3)
    assert.deepEqual(requests[2].targets, latest)
    await complete(requests[2])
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
