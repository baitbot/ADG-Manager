import { createHash } from 'node:crypto'
import { chmod, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'
import type { DashboardRankingRequest, DashboardRankingTarget, DashboardSnapshot } from '../src/models/dashboard'
import type { QueryLogDateRange, QueryLogMatch } from '../src/queryLogs'
import { queryLogDayMilliseconds, queryTimestamp } from '../src/models/queryLogs'
import { dashboardSummaries, matchesDashboardRanking, matchesQueryLog, summarizeDashboard } from './dashboard-summary'

const pruneBatchSize = 500
const dashboardRankingRequestLimit = 20

export type QueryLogCursor = { timestamp: number; key: string }
export type StoredQueryLogPage = {
  entries: Record<string, unknown>[]
  nextCursor: QueryLogCursor | null
  total: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function queryLogRecordKey(entry: Record<string, unknown>): string {
  const question = isRecord(entry.question) ? entry.question : {}
  const fingerprint = JSON.stringify([entry.time, question.name, question.type, entry.client, entry.reason])
  return createHash('sha256').update(fingerprint).digest('hex')
}

function queryLogTimestamp(entry: Record<string, unknown>): number {
  const time = entry.time
  let timestamp = Number.NaN
  if (typeof time === 'number') timestamp = time
  else if (typeof time === 'string') timestamp = Date.parse(time)
  return Number.isFinite(timestamp) ? timestamp : 0
}

function queryLogConditions(serverId: string, range?: QueryLogDateRange, since?: number) {
  const conditions = ['server_id = ?']
  const parameters: Array<string | number> = [serverId]
  if (range?.start !== undefined || since !== undefined) {
    conditions.push('queried_at >= ?')
    parameters.push(Math.max(range?.start ?? 0, since ?? 0))
  }
  if (range?.end !== undefined) {
    conditions.push('queried_at < ?')
    parameters.push(range.end)
  }
  return { conditions, parameters }
}

export class QueryLogStore {
  private manualPruneCutoff?: number

  private constructor(
    private readonly database: Database,
    private readonly databasePath: string,
  ) {}

  static async open(databasePath: string): Promise<QueryLogStore> {
    await mkdir(dirname(databasePath), { recursive: true })
    const database = new Database(databasePath, { create: true })
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS query_logs (
        server_id TEXT NOT NULL,
        record_key TEXT NOT NULL,
        queried_at INTEGER NOT NULL,
        entry_json TEXT NOT NULL,
        PRIMARY KEY (server_id, record_key)
      );
      CREATE INDEX IF NOT EXISTS query_logs_by_server_time ON query_logs (server_id, queried_at DESC);
      CREATE INDEX IF NOT EXISTS query_logs_by_time ON query_logs (queried_at);
    `)
    const store = new QueryLogStore(database, databasePath)
    await store.secureFiles()
    return store
  }

  load(serverId: string, since?: number, range?: QueryLogDateRange): Record<string, unknown>[] {
    const { conditions, parameters } = queryLogConditions(serverId, range, since)
    const rows = this.database
      .prepare(`
        SELECT entry_json FROM query_logs
        WHERE ${conditions.join(' AND ')}
        ORDER BY queried_at DESC
      `)
      .all(...parameters) as Array<{ entry_json: string }>
    return rows.map((row) => JSON.parse(row.entry_json) as Record<string, unknown>)
  }

  count(serverId: string, range?: QueryLogDateRange): number {
    const { conditions, parameters } = queryLogConditions(serverId, range)
    const row = this.database
      .prepare(`SELECT COUNT(*) AS total FROM query_logs WHERE ${conditions.join(' AND ')}`)
      .get(...parameters) as { total: number }
    return row.total
  }

  dashboard(serverIds: string[], range: { start: number; end: number }) {
    return summarizeDashboard(serverIds.map((id) => ({ id, entries: this.dashboardEntries(id, range) })), range)
  }

  dashboardProgress(serverIds: string[], range: { start: number; end: number }) {
    return dashboardSummaries(serverIds.map((id) => ({ id, entries: this.dashboardEntries(id, range) })), range)
  }

  dashboardRankingRequests(
    servers: { id: string; name: string }[],
    range: DashboardSnapshot['range'],
    target: DashboardRankingTarget,
  ): DashboardRankingRequest[] {
    const matches: DashboardRankingRequest[] = []
    for (const { id, name } of servers) {
      let count = 0
      for (const entry of this.dashboardEntries(id, range)) {
        if (!matchesDashboardRanking(entry, target)) continue
        matches.push({ serverId: id, serverName: name || id, entry })
        count += 1
        if (count === dashboardRankingRequestLimit) break
      }
    }
    matches.sort((left, right) => queryTimestamp(right.entry).getTime() - queryTimestamp(left.entry).getTime())
    return matches.slice(0, dashboardRankingRequestLimit)
  }

  private *dashboardEntries(serverId: string, range: QueryLogDateRange): Generator<Record<string, unknown>> {
    const { conditions, parameters } = queryLogConditions(serverId, range)
    const rows = this.database.prepare(`
      SELECT entry_json FROM query_logs
      WHERE ${conditions.join(' AND ')} ORDER BY queried_at DESC
    `).iterate(...parameters) as Iterable<{ entry_json: string }>
    for (const row of rows) yield JSON.parse(row.entry_json) as Record<string, unknown>
  }

  loadMatchingQueries(
    serverId: string,
    match: QueryLogMatch,
    { before, since, limit }: { before?: QueryLogCursor; since?: number; limit?: number },
    range?: QueryLogDateRange,
  ): StoredQueryLogPage {
    const { conditions, parameters } = queryLogConditions(serverId, range)
    const rows = this.database.prepare(`
      SELECT entry_json, queried_at, record_key FROM query_logs
      WHERE ${conditions.join(' AND ')}
      ORDER BY queried_at DESC, record_key DESC
    `).iterate(...parameters) as Iterable<{ entry_json: string; queried_at: number; record_key: string }>
    const entries: Record<string, unknown>[] = []
    let total = 0
    let last: QueryLogCursor | null = null
    let hasMore = false
    for (const { entry_json, queried_at, record_key } of rows) {
      const entry = JSON.parse(entry_json) as Record<string, unknown>
      if (!matchesQueryLog(entry, match)) continue
      total += 1
      if (since !== undefined && queried_at < since) continue
      if (before && (queried_at > before.timestamp || (queried_at === before.timestamp && record_key >= before.key)))
        continue
      if (limit !== undefined && entries.length >= limit) {
        hasMore = true
        continue
      }
      entries.push(entry)
      last = { timestamp: queried_at, key: record_key }
    }
    return { entries, total, nextCursor: hasMore ? last : null }
  }

  loadPage(serverId: string, limit: number, before?: QueryLogCursor, range?: QueryLogDateRange): StoredQueryLogPage {
    const { conditions, parameters } = queryLogConditions(serverId, range)
    if (before) {
      conditions.push('(queried_at < ? OR (queried_at = ? AND record_key < ?))')
      parameters.push(before.timestamp, before.timestamp, before.key)
    }
    const rows = this.database
      .prepare(`
        SELECT entry_json, queried_at, record_key FROM query_logs
        WHERE ${conditions.join(' AND ')}
        ORDER BY queried_at DESC, record_key DESC
        LIMIT ?
      `)
      .all(...parameters, limit + 1) as Array<{ entry_json: string; queried_at: number; record_key: string }>
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      entries: page.map((row) => JSON.parse(row.entry_json) as Record<string, unknown>),
      nextCursor: hasMore && last ? { timestamp: last.queried_at, key: last.record_key } : null,
      total: this.count(serverId, range),
    }
  }

  get pruning(): boolean {
    return this.manualPruneCutoff !== undefined
  }

  async prune(retentionDays: number, onProgress?: (percent: number) => void): Promise<number> {
    if (this.pruning) throw new Error('Query log pruning is already running.')
    const cutoff = Date.now() - retentionDays * queryLogDayMilliseconds
    this.manualPruneCutoff = cutoff
    try {
      await Bun.sleep(0)
      const count = this.database
        .prepare<{ total: number }, [number]>('SELECT COUNT(*) AS total FROM query_logs WHERE queried_at < ?')
        .get(cutoff)
      const total = count?.total ?? 0
      let deleted = 0
      let reported = 0
      while (deleted < total) {
        await Bun.sleep(0) // NOSONAR: let Bun serve other requests between SQLite writes.
        const target = Math.ceil((total * (reported + 10)) / 100)
        const batchSize = Math.min(pruneBatchSize, target - deleted)
        const changes = this.deleteExpiredBatch(cutoff, batchSize)
        deleted += changes
        const percent = Math.floor((deleted * 10) / total) * 10
        if (percent > reported && percent < 100) {
          reported = percent
          onProgress?.(percent)
        }
        if (changes < batchSize) break
      }
      return deleted
    } finally {
      this.manualPruneCutoff = undefined
    }
  }

  private deleteExpiredBatch(cutoff: number, limit: number): number {
    return this.database.prepare(`
      DELETE FROM query_logs WHERE rowid IN (
        SELECT rowid FROM query_logs WHERE queried_at < ? ORDER BY queried_at LIMIT ?
      )
    `).run(cutoff, limit).changes
  }

  async store(
    serverId: string,
    entries: unknown[],
    retentionDays: number,
    since?: number,
    limit?: number,
    range?: QueryLogDateRange,
  ): Promise<StoredQueryLogPage> {
    await this.ingest(serverId, entries, retentionDays)
    if (since !== undefined)
      return { entries: this.load(serverId, since, range), nextCursor: null, total: this.count(serverId, range) }
    if (limit !== undefined) return this.loadPage(serverId, limit, undefined, range)
    return { entries: this.load(serverId, undefined, range), nextCursor: null, total: this.count(serverId, range) }
  }

  async ingest(serverId: string, entries: unknown[], retentionDays: number): Promise<number> {
    const writeStartedAt = performance.now()
    const cutoff = Date.now() - retentionDays * queryLogDayMilliseconds
    const insertCutoff = Math.max(cutoff, this.manualPruneCutoff ?? cutoff)
    const validEntries = entries.filter(isRecord)
    const upsert = this.database.prepare(`
      INSERT INTO query_logs (server_id, record_key, queried_at, entry_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (server_id, record_key) DO UPDATE SET
        queried_at = excluded.queried_at,
        entry_json = excluded.entry_json
    `)
    this.database.transaction(() => {
      for (const entry of validEntries) {
        const time = queryLogTimestamp(entry)
        if (time >= insertCutoff) upsert.run(serverId, queryLogRecordKey(entry), time, JSON.stringify(entry))
      }
      if (!this.pruning) this.deleteExpiredBatch(cutoff, pruneBatchSize)
    })()
    const databaseWriteMs = performance.now() - writeStartedAt
    await this.secureFiles()
    return databaseWriteMs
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
