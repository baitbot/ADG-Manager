import type { AdGuardServerConfig } from '../config'
import type {
  QueryLogCursor,
  QueryLogDateRange,
  QueryLogMatch,
  QueryLogPruneEvent,
  QueryLogPruneResult,
  QueryLogServerResult,
} from '../queryLogs'
import type {
  DashboardEvent,
  DashboardRankingRequest,
  DashboardRankingScope,
  DashboardRankingTarget,
  DashboardServerStatus,
  DashboardSnapshot,
} from '../models/dashboard'
import { emptyDashboardTotals } from '../models/dashboard'
import { getError, managerRequestHeaders } from './http'

class QueryLogReadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function readQueryLogResponse<T = QueryLogServerResult>(url: string, signal?: AbortSignal): Promise<T & { frontendRequestMs: number }> {
  const startedAt = performance.now()
  const timeout = AbortSignal.timeout(8_000)
  const response = await fetch(url, {
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new QueryLogReadError(await getError(response), response.status)
  const result = (await response.json()) as T
  return { ...result, frontendRequestMs: performance.now() - startedAt }
}

function failedQueryLogResult(server: AdGuardServerConfig, error: unknown): QueryLogServerResult {
  const accessDenied = error instanceof QueryLogReadError && (error.status === 401 || error.status === 403)
  return {
    id: server.id,
    name: server.name,
    status: 'offline',
    entries: [],
    checkedAt: new Date().toISOString(),
    error: error instanceof Error ? error.message : 'Could not read cached query logs.',
    readFailed: !accessDenied,
    ...(accessDenied ? { total: 0, accessDenied: true } : {}),
  }
}

function addDateRange(query: URLSearchParams, range?: QueryLogDateRange): void {
  if (range?.start !== undefined) query.set('start', String(range.start))
  if (range?.end !== undefined) query.set('end', String(range.end))
}

function addQueryMatch(query: URLSearchParams, match?: QueryLogMatch): void {
  if (!match) return
  query.set('domain', match.domain)
  query.set('client', match.client)
  query.set('outcome', match.outcome)
}

export async function fetchQueryLogServer(
  server: AdGuardServerConfig,
  since?: number,
  limit?: number,
  range?: QueryLogDateRange,
  signal?: AbortSignal,
  match?: QueryLogMatch,
): Promise<QueryLogServerResult> {
  try {
    const query = new URLSearchParams()
    if (since !== undefined) query.set('since', String(since))
    if (limit !== undefined) query.set('limit', String(limit))
    addDateRange(query, range)
    addQueryMatch(query, match)
    const search = query.toString()
    const suffix = search ? `?${search}` : ''
    return await readQueryLogResponse(`/api/query-log/${encodeURIComponent(server.id)}${suffix}`, signal)
  } catch (error) {
    return failedQueryLogResult(server, error)
  }
}

export async function fetchOlderQueryLogPage(
  server: AdGuardServerConfig,
  cursor: QueryLogCursor,
  pageSize: number,
  range?: QueryLogDateRange,
  signal?: AbortSignal,
  match?: QueryLogMatch,
): Promise<QueryLogServerResult> {
  try {
    const query = new URLSearchParams({
      before: String(cursor.timestamp),
      beforeKey: cursor.key,
      limit: String(pageSize),
    })
    addDateRange(query, range)
    addQueryMatch(query, match)
    return await readQueryLogResponse(`/api/query-log/${encodeURIComponent(server.id)}?${query}`, signal)
  } catch (error) {
    const result = failedQueryLogResult(server, error)
    return {
      ...result,
      paged: true,
      nextCursor: result.readFailed ? cursor : null,
    }
  }
}

export async function pruneExpiredQueryLogs(onProgress: (percent: number) => void): Promise<QueryLogPruneResult> {
  const response = await fetch('/api/query-log/prune', {
    method: 'POST',
    headers: { ...managerRequestHeaders, Accept: 'application/x-ndjson' },
  })
  if (!response.ok) throw new Error(await getError(response))
  if (response.headers.get('content-type')?.includes('application/json')) return response.json()
  if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson'))
    throw new Error('The prune request returned an unexpected response.')

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  try {
    let buffered = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) throw new Error('The connection closed before pruning was confirmed.')
      const lines = (buffered + value).split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const event = JSON.parse(line) as QueryLogPruneEvent
        switch (event.type) {
          case 'progress':
            onProgress(event.percent)
            break
          case 'complete':
            return event.result
          case 'error':
            throw new Error(event.error)
          default:
            throw new Error('The prune request returned an unexpected update.')
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function fetchDashboardRanking(
  { kind, outcome, value }: DashboardRankingTarget,
  { range, serverIds }: DashboardRankingScope,
  signal: AbortSignal,
): Promise<DashboardRankingRequest[]> {
  const query = new URLSearchParams({ kind, outcome, value })
  addDateRange(query, range)
  for (const id of serverIds) query.append('server', id)
  const { requests } = await readQueryLogResponse<{ requests: DashboardRankingRequest[] }>(
    `/api/dashboard/ranking?${query}`,
    signal,
  )
  return requests
}

export async function fetchDashboardSummary(
  signal?: AbortSignal,
  onProgress?: (snapshot: DashboardSnapshot, statuses: DashboardServerStatus[]) => void,
): Promise<DashboardSnapshot | { error: string; accessDenied: boolean }> {
  const timeout = new AbortController()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const resetDeadline = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => timeout.abort(new DOMException('Dashboard read timed out.', 'TimeoutError')), 8_000)
  }
  resetDeadline()
  try {
    const startedAt = performance.now()
    const readSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    const response = await fetch('/api/dashboard', { cache: 'no-store', signal: readSignal })
    if (!response.ok) throw new QueryLogReadError(await getError(response), response.status)
    if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson'))
      throw new Error('The dashboard returned an unexpected response.')
    return await readDashboardStream(response, readSignal, startedAt, resetDeadline, onProgress)
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Could not read dashboard statistics.',
      accessDenied: error instanceof QueryLogReadError && (error.status === 401 || error.status === 403),
    }
  } finally {
    clearTimeout(idleTimer)
  }
}

type DashboardStreamState = {
  snapshot?: DashboardSnapshot
  statuses: DashboardServerStatus[]
  complete: boolean
  expectedIds: Set<string>
  receivedIds: Set<string>
}

function applyDashboardStatus(
  state: DashboardStreamState,
  event: Extract<DashboardEvent, { type: 'status' }>,
  onProgress?: (snapshot: DashboardSnapshot, statuses: DashboardServerStatus[]) => void,
): void {
  const range = event.range
  const validRange = Number.isSafeInteger(range?.start) && Number.isSafeInteger(range?.end) && range.start < range.end
  if (state.snapshot || !Array.isArray(event.servers) || !validRange)
    throw new Error('The dashboard returned invalid status data.')
  state.statuses = event.servers
  for (const source of state.statuses) {
    if (typeof source.id !== 'string' || state.expectedIds.has(source.id))
      throw new Error('The dashboard returned invalid servers.')
    state.expectedIds.add(source.id)
  }
  state.snapshot = { range, servers: [], totals: emptyDashboardTotals() }
  onProgress?.(state.snapshot, state.statuses)
}

function applyDashboardServer(
  state: DashboardStreamState,
  event: Extract<DashboardEvent, { type: 'server' }>,
  onProgress?: (snapshot: DashboardSnapshot, statuses: DashboardServerStatus[]) => void,
): void {
  const server = event.server
  if (!state.snapshot) throw new Error('The dashboard returned invalid statistics.')
  if (!state.expectedIds.has(server?.id) || state.receivedIds.has(server.id))
    throw new Error('The dashboard returned invalid statistics.')
  if (!Array.isArray(server.metrics?.minuteCounts) || !event.totals)
    throw new Error('The dashboard returned invalid statistics.')
  state.receivedIds.add(server.id)
  state.snapshot = { ...state.snapshot, servers: [...state.snapshot.servers, server], totals: event.totals }
  onProgress?.(state.snapshot, state.statuses)
}

function consumeDashboardEvent(
  state: DashboardStreamState,
  line: string,
  onProgress?: (snapshot: DashboardSnapshot, statuses: DashboardServerStatus[]) => void,
): void {
  if (!line.trim()) return
  const event = JSON.parse(line) as DashboardEvent
  if (state.complete) throw new Error('Unexpected data after dashboard completion.')
  switch (event.type) {
    case 'status':
      applyDashboardStatus(state, event, onProgress)
      return
    case 'server':
      applyDashboardServer(state, event, onProgress)
      return
    case 'complete':
      if (!state.snapshot || state.receivedIds.size !== state.expectedIds.size)
        throw new Error('Dashboard statistics are incomplete.')
      state.complete = true
      return
    default:
      throw new Error('The dashboard returned an unexpected update.')
  }
}

async function readDashboardStream(
  response: Response,
  signal: AbortSignal,
  startedAt: number,
  resetDeadline: () => void,
  onProgress?: (snapshot: DashboardSnapshot, statuses: DashboardServerStatus[]) => void,
): Promise<DashboardSnapshot> {
  if (!response.body) throw new Error('The dashboard returned an unexpected response.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const state: DashboardStreamState = {
    statuses: [],
    complete: false,
    expectedIds: new Set(),
    receivedIds: new Set(),
  }
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    let buffered = ''
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (!done) resetDeadline()
      buffered += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let newline = buffered.indexOf('\n')
      while (newline >= 0) {
        consumeDashboardEvent(state, buffered.slice(0, newline), onProgress)
        buffered = buffered.slice(newline + 1)
        newline = buffered.indexOf('\n')
      }
      if (done) {
        consumeDashboardEvent(state, buffered, onProgress)
        break
      }
    }
    if (!state.complete || !state.snapshot) throw new Error('Dashboard statistics are incomplete. Please refresh.')
    return { ...state.snapshot, frontendRequestMs: performance.now() - startedAt }
  } finally {
    signal.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
