import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Database } from 'bun:sqlite'
import { ManagerSessionStore } from '../server/session-store.ts'

const temporaryRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()
const credentialHash = createHash('sha256').update('test-write-token').digest('hex')
const sessionHash = (id) => createHash('sha256').update(id).digest('hex')

test('legacy session databases migrate without deleting rows and require unbound sessions to sign in again', async (t) => {
  const directory = await mkdtemp(join(temporaryRoot, 'adg-session-migration-'))
  const databasePath = join(directory, 'sessions.sqlite')
  const database = new Database(databasePath, { create: true })
  t.after(async () => {
    database.close()
    await rm(directory, { recursive: true, force: true })
  })
  database.exec(`
    CREATE TABLE manager_sessions (
      session_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `)
  const legacyId = 'a'.repeat(43)
  const expiresAt = Date.now() + 60_000
  const insertLegacy = database.prepare('INSERT INTO manager_sessions (session_hash, expires_at) VALUES (?, ?)')
  insertLegacy.run(sessionHash(legacyId), expiresAt)

  const store = await ManagerSessionStore.open(databasePath)
  const migrated = database.query('SELECT session_hash, expires_at, credential_hash FROM manager_sessions').all()
  assert.deepEqual(migrated, [{ session_hash: sessionHash(legacyId), expires_at: expiresAt, credential_hash: '' }])

  const created = store.create(credentialHash)
  assert.equal(store.expiresAt(created.sessionId, credentialHash), created.expiresAt)
  const reopened = await ManagerSessionStore.open(databasePath)
  assert.equal(reopened.expiresAt(created.sessionId, credentialHash), created.expiresAt)
  assert.equal(
    database
      .query('PRAGMA table_info(manager_sessions)')
      .all()
      .filter((row) => row.name === 'credential_hash').length,
    1,
  )
  assert.equal(reopened.expiresAt(legacyId, credentialHash), null)

  // Older writers can still insert rows, but the new reader rejects sessions without token binding.
  const mixedVersionId = 'b'.repeat(43)
  insertLegacy.run(sessionHash(mixedVersionId), expiresAt)
  assert.equal(reopened.expiresAt(mixedVersionId, credentialHash), null)
  assert.equal(reopened.expiresAt(created.sessionId, credentialHash), created.expiresAt)
})

test('fresh session databases keep credential binding across repeated opens', async (t) => {
  const directory = await mkdtemp(join(temporaryRoot, 'adg-session-storage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const databasePath = join(directory, 'data', 'sessions.sqlite')
  const store = await ManagerSessionStore.open(databasePath)
  const created = store.create(credentialHash)
  const reopened = await ManagerSessionStore.open(databasePath)
  assert.equal(reopened.expiresAt(created.sessionId, credentialHash), created.expiresAt)
  assert.equal(reopened.expiresAt(created.sessionId, 'different-token-hash'), null)
})
