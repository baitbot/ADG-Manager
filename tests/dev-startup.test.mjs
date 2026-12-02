import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const devPath = fileURLToPath(new URL('../dev.ts', import.meta.url))

function runDev(apiPort) {
  return spawnSync('bun', ['run', devPath], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, HOST: '127.0.0.1', API_PORT: apiPort, LOG_LEVEL: 'error' },
    encoding: 'utf8',
    timeout: 10_000,
  })
}

test('development startup rejects invalid API ports before spawning children', (t) => {
  const result = runDev('70000')
  if (result.error?.code === 'ENOENT') return t.skip('Bun is required for dev startup tests')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /dev_port_check_failed/)
})

test('development startup rejects API and Vite port collision', (t) => {
  const result = runDev('5173')
  if (result.error?.code === 'ENOENT') return t.skip('Bun is required for dev startup tests')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /API and Vite are both configured to use port 5173/)
})
