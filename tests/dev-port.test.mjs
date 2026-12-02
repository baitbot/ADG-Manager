import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import test from 'node:test'
import { assertPortAvailable } from '../dev.ts'

test('development port check accepts free port and rejects occupied port', async (t) => {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  t.after(() => new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve()))))

  await assertPortAvailable('127.0.0.1', 0, 'API server')
  await assert.rejects(assertPortAvailable('127.0.0.1', port, 'API server'), /API server cannot start/)
})
