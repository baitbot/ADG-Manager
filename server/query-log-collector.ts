import { readFileSync } from 'node:fs'
import { cpus, freemem, platform, totalmem } from 'node:os'
import { logger } from '../logger'
import type { AdGuardServerConfig, AppConfig } from '../src/models/config'
import type { QueryLogCollectionTimings } from '../src/models/performance'
import { adGuardRequest } from './adguard-client'
import type { QueryLogStore } from './query-log-store'

const pageSize = 100
const historyWindowMs = 24 * 60 * 60 * 1_000

type PollStatus = {
  status: 'online' | 'offline'
  checkedAt: string
  error?: string
  timings?: QueryLogCollectionTimings
}
type ResourceUsage = { cpuPercent: number; memoryPercent: number }
type UpstreamPage = { entries: Record<string, unknown>[]; cursor?: string; newest?: bigint; oldest?: bigint }
type ReadPageResult = UpstreamPage & { dnsFetchMs: number }
type CatchupCheckpoint = { cursor: string; target: bigint }
type ServerCollection = {
  server: AdGuardServerConfig
  retentionDays: number
  abort: AbortController
  status?: PollStatus
  watermark?: bigint
  historyCursor?: string
  historyComplete: boolean
  historyError?: string
  catchupError?: string
  catchupPending?: CatchupCheckpoint
  nextRequestAt?: number
  liveTask?: Promise<void>
  catchupTask?: Promise<void>
  historyTask?: Promise<void>
}

const initialRetryDelayMs = 1_000
const maximumRetryDelayMs = 30_000
const cpuSampleIntervalMs = 1_000
const highResourceUsageThresholdPercent = 80
const throttledRequestIntervalMs = 5_000
const livePollIntervalMs = 1_000

function createSystemCpuUsageReader(): () => number {
  let previous = cpus()
  let sampledAt = performance.now()
  let usagePercent = 0

  return () => {
    const now = performance.now()
    if (now - sampledAt < cpuSampleIntervalMs) return usagePercent

    const current = cpus()
    let totalDelta = 0
    let idleDelta = 0
    if (current.length === previous.length) {
      for (let index = 0; index < current.length; index += 1) {
        const before = previous[index].times
        const after = current[index].times
        totalDelta +=
          after.user - before.user +
          (after.nice - before.nice) +
          (after.sys - before.sys) +
          (after.irq - before.irq) +
          (after.idle - before.idle)
        idleDelta += after.idle - before.idle
      }
    }
    previous = current
    sampledAt = now

    if (totalDelta > 0 && idleDelta >= 0) {
      usagePercent = Math.min(100, Math.max(0, (100 * (totalDelta - idleDelta)) / totalDelta))
    }
    return usagePercent
  }
}

function createSystemResourceUsageReader(): () => ResourceUsage {
  const readCpuUsage = createSystemCpuUsageReader()
  let memorySampledAt = performance.now() - cpuSampleIntervalMs
  let memoryPercent = 0

  return () => {
    const now = performance.now()
    if (now - memorySampledAt >= cpuSampleIntervalMs) {
      memoryPercent = systemMemoryUsagePercent()
      memorySampledAt = now
    }
    return {
      cpuPercent: readCpuUsage(),
      memoryPercent,
    }
  }
}

function systemMemoryUsagePercent(): number {
  if (platform() === 'linux') {
    try {
      const memoryInfo = readFileSync('/proc/meminfo', 'utf8')
      const totalKb = Number(/^MemTotal:\s+(\d+)\s+kB$/m.exec(memoryInfo)?.[1])
      const availableKb = Number(/^MemAvailable:\s+(\d+)\s+kB$/m.exec(memoryInfo)?.[1])
      if (totalKb > 0 && availableKb >= 0) {
        return Math.min(100, Math.max(0, (100 * (totalKb - availableKb)) / totalKb))
      }
    } catch {
      // Fall back to the platform's free-memory reading if procfs is unavailable.
    }
  }

  const totalMemory = totalmem()
  const freeMemory = freemem()
  return totalMemory > 0 ? Math.min(100, Math.max(0, (100 * (totalMemory - freeMemory)) / totalMemory)) : 0
}

function waitForRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timeout = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function mergeCatchupCheckpoints(left: CatchupCheckpoint, right: CatchupCheckpoint): CatchupCheckpoint {
  return {
    cursor: timestamp(left.cursor) >= timestamp(right.cursor) ? left.cursor : right.cursor,
    target: left.target <= right.target ? left.target : right.target,
  }
}

// Keep AdGuard's nanosecond precision: distinct pagination cursors can be less
// than a millisecond apart. Never round a cursor through a JavaScript Date.
function timestamp(value: unknown): bigint {
  if (typeof value !== 'string') throw new Error('AdGuard Home returned an invalid query-log timestamp.')
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  const seconds = match ? Date.parse(`${match[1]}${match[3]}`) : Number.NaN
  if (!match || !Number.isFinite(seconds)) throw new Error('AdGuard Home returned an invalid query-log timestamp.')
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'))
}

function parsePage(payload: unknown): UpstreamPage {
  if (typeof payload !== 'object' || payload === null || !('data' in payload) || !Array.isArray(payload.data))
    throw new Error('AdGuard Home returned an unexpected query-log response.')
  if (payload.data.length > pageSize) throw new Error('AdGuard Home exceeded the query-log page size.')
  let newest: bigint | undefined
  let oldest: bigint | undefined
  let cursor: string | undefined
  const entries = payload.data.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry) || !('time' in entry))
      throw new Error('AdGuard Home returned an invalid query-log entry.')
    const time = timestamp(entry.time)
    if (newest === undefined || time > newest) newest = time
    if (oldest === undefined || time < oldest) {
      oldest = time
      cursor = entry.time as string
    }
    return entry as Record<string, unknown>
  })
  // AdGuard may scan past excluded entries. Its oldest token is the cursor,
  // not a positional offset into the constantly growing query log.
  if ('oldest' in payload && payload.oldest !== '' && payload.oldest !== undefined) {
    const scannedOldest = timestamp(payload.oldest)
    if (oldest !== undefined && scannedOldest > oldest)
      throw new Error('AdGuard Home returned an inconsistent query-log cursor.')
    oldest = scannedOldest
    cursor = payload.oldest as string
  }
  return { entries, cursor, newest, oldest }
}

export class QueryLogCollector {
  private readonly servers = new Map<string, ServerCollection>()
  private readonly tasks = new Set<Promise<void>>()
  private stopped = false
  private readonly readResourceUsage: () => ResourceUsage

  constructor(private readonly store: QueryLogStore, readResourceUsage = createSystemResourceUsageReader()) {
    this.readResourceUsage = readResourceUsage
  }

  configure(config: AppConfig): void {
    if (this.stopped) return
    const enabled = new Map(config.servers.filter((server) => server.enabled).map((server) => [server.id, server]))
    for (const [id, state] of this.servers) {
      const server = enabled.get(id)
      if (
        !server ||
        server.url !== state.server.url ||
        server.username !== state.server.username ||
        server.password !== state.server.password ||
        config.query_log_retention_days !== state.retentionDays
      ) {
        state.abort.abort()
        this.servers.delete(id)
      }
    }
    for (const [id, server] of enabled) {
      if (this.servers.has(id)) continue
      this.servers.set(id, {
        server: { ...server },
        retentionDays: config.query_log_retention_days,
        abort: new AbortController(),
        historyComplete: false,
      })
    }
  }

  status(serverId: string): PollStatus | undefined {
    const state = this.servers.get(serverId)
    if (!state?.status) return undefined
    const error = state.catchupError ?? state.historyError
    return error ? { ...state.status, error } : state.status
  }

  start(): void {
    if (this.stopped) return
    for (const state of this.servers.values()) {
      if (state.liveTask !== undefined) continue
      state.liveTask = this.track(
        this.runLivePolls(state).finally(() => {
          state.liveTask = undefined
        }),
      )
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const state of this.servers.values()) state.abort.abort()
    await Promise.all(this.tasks)
  }

  private track(task: Promise<void>): Promise<void> {
    this.tasks.add(task)
    void task.finally(() => this.tasks.delete(task))
    return task
  }

  private async readPage(state: ServerCollection, cursor?: string): Promise<ReadPageResult> {
    await this.waitForResourceThrottle(state)
    state.abort.signal.throwIfAborted()
    const parameters = new URLSearchParams({ limit: String(pageSize) })
    if (cursor) parameters.set('older_than', cursor)
    const fetchStartedAt = performance.now()
    const payload = await adGuardRequest(state.server, `/control/querylog?${parameters}`, undefined, {
      redirect: 'error',
      signal: state.abort.signal,
    })
    const page = parsePage(payload)
    const dnsFetchMs = performance.now() - fetchStartedAt
    state.abort.signal.throwIfAborted()
    if (cursor && page.oldest !== undefined && page.oldest >= timestamp(cursor))
      throw new Error('AdGuard Home query-log pagination did not advance.')
    return { ...page, dnsFetchMs }
  }

  private async waitForResourceThrottle(state: ServerCollection): Promise<void> {
    while (true) {
      state.abort.signal.throwIfAborted()
      const now = performance.now()
      const waitMs = (state.nextRequestAt ?? now) - now
      if (waitMs > 0) {
        if (!this.isResourceUsageHigh()) {
          state.nextRequestAt = now
          continue
        }
        await waitForRetry(state.abort.signal, Math.min(waitMs, cpuSampleIntervalMs))
        continue
      }

      state.nextRequestAt =
        now + (this.isResourceUsageHigh() ? throttledRequestIntervalMs : 0)
      return
    }
  }

  private isResourceUsageHigh(): boolean {
    const usage = this.readResourceUsage()
    return (
      usage.cpuPercent >= highResourceUsageThresholdPercent ||
      usage.memoryPercent >= highResourceUsageThresholdPercent
    )
  }

  private async savePage(state: ServerCollection, page: UpstreamPage): Promise<number> {
    state.abort.signal.throwIfAborted()
    const databaseWriteMs = await this.store.ingest(state.server.id, page.entries, state.retentionDays)
    state.abort.signal.throwIfAborted()
    return databaseWriteMs
  }

  private async runLivePolls(state: ServerCollection): Promise<void> {
    let retryDelayMs = initialRetryDelayMs
    while (!state.abort.signal.aborted) {
      try {
        await this.collectLatestPage(state)
        retryDelayMs = initialRetryDelayMs
        await waitForRetry(state.abort.signal, livePollIntervalMs)
      } catch (error) {
        if (state.abort.signal.aborted) return
        state.status = {
          status: 'offline',
          checkedAt: new Date().toISOString(),
          error: error instanceof Error ? error.message : 'Could not collect query logs.',
        }
        logger.error('background_query_log_poll_server_failed', { server_id: state.server.id })
        await waitForRetry(state.abort.signal, retryDelayMs) // NOSONAR: retry backoff completes before the next attempt.
        retryDelayMs = Math.min(retryDelayMs * 2, maximumRetryDelayMs)
      }
    }
  }

  private async collectLatestPage(state: ServerCollection): Promise<void> {
    const page = await this.readPage(state)
    const databaseWriteMs = await this.savePage(state, page)
    state.status = {
      status: 'online',
      checkedAt: new Date().toISOString(),
      timings: { dnsFetchMs: page.dnsFetchMs, databaseWriteMs },
    }
    const previousWatermark = state.watermark
    if (
      previousWatermark !== undefined &&
      page.cursor &&
      page.oldest !== undefined &&
      page.oldest > previousWatermark
    ) {
      this.enqueueCatchup(state, { cursor: page.cursor, target: previousWatermark })
    }
    if (page.newest !== undefined && (state.watermark === undefined || page.newest > state.watermark))
      state.watermark = page.newest
    if (!state.historyComplete && state.historyTask === undefined) {
      if (!state.historyCursor) state.historyCursor = page.cursor
      if (state.historyCursor) {
        state.historyTask = this.track(
          this.collectHistory(state).finally(() => {
            state.historyTask = undefined
          }),
        )
      }
    }
  }

  private enqueueCatchup(state: ServerCollection, checkpoint: CatchupCheckpoint): void {
    state.catchupPending = state.catchupPending
      ? mergeCatchupCheckpoints(state.catchupPending, checkpoint)
      : checkpoint
    if (state.catchupTask !== undefined) return
    state.catchupTask = this.track(
      this.drainCatchup(state).finally(() => {
        state.catchupTask = undefined
        if (state.catchupPending && !state.abort.signal.aborted) this.enqueueCatchup(state, state.catchupPending)
      }),
    )
  }

  private async drainCatchup(state: ServerCollection): Promise<void> {
    let retryDelayMs = initialRetryDelayMs
    while (!state.abort.signal.aborted && state.catchupPending) {
      const checkpoint = state.catchupPending
      state.catchupPending = undefined
      try {
        let page = await this.readPage(state, checkpoint.cursor)
        await this.savePage(state, page)
        while (page.cursor && page.oldest !== undefined && page.oldest > checkpoint.target) {
          page = await this.readPage(state, page.cursor) // NOSONAR: the next cursor depends on this page.
          await this.savePage(state, page) // NOSONAR: persist each page before following its cursor.
        }
        state.catchupError = undefined
        retryDelayMs = initialRetryDelayMs
      } catch {
        if (state.abort.signal.aborted) return
        state.catchupError = 'Live query-log catch-up failed; it will be retried.'
        logger.error('background_query_log_catchup_failed', { server_id: state.server.id })
        state.catchupPending = state.catchupPending
          ? mergeCatchupCheckpoints(checkpoint, state.catchupPending)
          : checkpoint
        await waitForRetry(state.abort.signal, retryDelayMs) // NOSONAR: retry backoff completes before the next attempt.
        retryDelayMs = Math.min(retryDelayMs * 2, maximumRetryDelayMs)
      }
    }
  }

  private async collectHistory(state: ServerCollection): Promise<void> {
    try {
      const cutoff = BigInt(Date.now() - historyWindowMs) * 1_000_000n
      while (state.historyCursor && timestamp(state.historyCursor) >= cutoff) {
        const page = await this.readPage(state, state.historyCursor) // NOSONAR: history pagination uses the returned cursor.
        await this.savePage(state, page) // NOSONAR: persist the page before advancing the history cursor.
        state.historyCursor = page.cursor
      }
      state.historyComplete = true
      state.historyError = undefined
    } catch {
      if (state.abort.signal.aborted) return
      state.historyError = 'Historical query-log collection failed; it will be retried.'
      logger.error('background_query_log_backfill_failed', { server_id: state.server.id })
      await waitForRetry(state.abort.signal, initialRetryDelayMs)
    }
  }
}
