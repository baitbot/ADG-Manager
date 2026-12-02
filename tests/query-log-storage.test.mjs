import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { QueryLogStore } from '../server/query-log-store.ts'

const serverUrl = new URL('../server.ts', import.meta.url).href
const temporaryRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()

test('linked query pages keep a stable cursor through exact matches at the same timestamp', async () => {
  const store = await QueryLogStore.open(':memory:')
  const time = Date.now() - 1_000
  const match = { domain: 'blocked.example', client: '2001:db8::1', outcome: 'blocked' }
  const entry = { time, question: { name: 'blocked.example.', type: 'A' }, client: match.client, reason: 'FilteredBlackList' }
  await store.ingest('dns', [
    entry,
    { ...entry, question: { ...entry.question, type: 'AAAA' } },
    { ...entry, reason: 'NotFilteredWhiteList' },
    { ...entry, question: { name: 'other.blocked.example.' } },
    { ...entry, client: '2001:db8::10' },
    { ...entry, time: time - 2_000 },
  ], 1)
  await store.ingest('other-dns', [entry], 1)
  const range = { start: time - 1_000, end: time + 1_000 }
  const page = store.loadMatchingQueries('dns', match, { limit: 1 }, range)
  assert.equal(page.total, 2)
  assert.ok(page.nextCursor)
  const next = store.loadMatchingQueries('dns', match, { limit: 1, before: page.nextCursor }, range)
  assert.equal(next.total, 2)
  assert.equal(next.nextCursor, null)
  assert.deepEqual([...page.entries, ...next.entries].map((row) => row.question.type).sort(), ['A', 'AAAA'])
})

for (const location of ['default', 'relative', 'absolute']) {
  test(`query-log database supports ${location} paths with restricted permissions`, (t) => {
    const directory = mkdtempSync(join(temporaryRoot, 'adg-storage-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const databasePath =
      location === 'default' ? join(directory, 'query-logs.sqlite') : join(directory, 'data', 'query-logs.sqlite')
    const env = {
      ...process.env,
      HOST: '127.0.0.1',
      API_PORT: '0',
      CONFIG_FILE: join(directory, 'config.yml'),
      CONFIG_WRITE_TOKEN: '',
      LOG_LEVEL: 'error',
    }
    delete env.QUERY_LOG_DB_FILE
    if (location !== 'default')
      env.QUERY_LOG_DB_FILE = location === 'relative' ? './data/query-logs.sqlite' : databasePath

    const result = spawnSync('bun', ['--eval', `await import(${JSON.stringify(serverUrl)}); process.exit(0)`], {
      cwd: directory,
      env,
      encoding: 'utf8',
      timeout: 10_000,
    })
    if (result.error?.code === 'ENOENT') return t.skip('Bun is required for query-log storage tests')
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(statSync(databasePath).mode & 0o777, 0o600)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${databasePath}${suffix}`
      if (existsSync(sidecar)) assert.equal(statSync(sidecar).mode & 0o777, 0o600)
    }
    if (location !== 'default') assert.equal(existsSync(join(directory, 'query-logs.sqlite')), false)
  })
}
