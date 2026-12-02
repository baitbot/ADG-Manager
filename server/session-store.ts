import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'

export const managerSessionTtlMs = 60 * 24 * 60 * 60 * 1_000

function sessionHash(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex')
}

export class ManagerSessionStore {
  private constructor(
    private readonly database: Database,
    private readonly databasePath: string,
  ) {}

  static async open(databasePath: string): Promise<ManagerSessionStore> {
    await mkdir(dirname(databasePath), { recursive: true })
    const database = new Database(databasePath, { create: true })
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS manager_sessions (
        session_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        credential_hash TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS manager_sessions_by_expiry ON manager_sessions (expires_at);
    `)
    database
      .transaction(() => {
        const columns = database.prepare('PRAGMA table_info(manager_sessions)').all() as Array<{ name: string }>
        if (!columns.some((column) => column.name === 'credential_hash')) {
          // Legacy sessions have no token binding, so they must not inherit the current token's authority.
          database.exec("ALTER TABLE manager_sessions ADD COLUMN credential_hash TEXT NOT NULL DEFAULT ''")
        }
      })
      .immediate()
    const store = new ManagerSessionStore(database, databasePath)
    await store.secureFiles()
    return store
  }

  create(credentialHash: string): { sessionId: string; expiresAt: number } {
    const sessionId = randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + managerSessionTtlMs
    this.database.prepare('DELETE FROM manager_sessions WHERE expires_at <= ?').run(Date.now())
    this.database
      .prepare('INSERT INTO manager_sessions (session_hash, expires_at, credential_hash) VALUES (?, ?, ?)')
      .run(sessionHash(sessionId), expiresAt, credentialHash)
    return { sessionId, expiresAt }
  }

  expiresAt(sessionId: string, credentialHash: string): number | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(sessionId)) return null
    const hash = sessionHash(sessionId)
    const row = this.database
      .prepare('SELECT expires_at, credential_hash FROM manager_sessions WHERE session_hash = ?')
      .get(hash) as { expires_at: number; credential_hash: string } | null | undefined
    if (!row) return null
    if (row.expires_at <= Date.now() || row.credential_hash !== credentialHash) {
      this.revoke(sessionId)
      return null
    }
    return row.expires_at
  }

  revoke(sessionId: string): void {
    if (!/^[A-Za-z0-9_-]{43}$/.test(sessionId)) return
    this.database.prepare('DELETE FROM manager_sessions WHERE session_hash = ?').run(sessionHash(sessionId))
  }

  private async secureFiles(): Promise<void> {
    await Promise.all(
      [this.databasePath, `${this.databasePath}-wal`, `${this.databasePath}-shm`].map(async (path) => {
        try {
          await chmod(path, 0o600)
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
        }
      }),
    )
  }
}
