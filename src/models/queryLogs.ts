import type { QueryLogCollectionTimings } from './performance'

export const queryLogDayMilliseconds = 24 * 60 * 60 * 1_000
export type QueryLogPruneResult = { deleted: number; retention_days: number }
export type QueryLogPruneEvent =
  | { type: 'progress'; percent: number }
  | { type: 'complete'; result: QueryLogPruneResult }
  | { type: 'error'; error: string }

export type RankedQueryValue = { value: string; count: number }
export type QueryLogCursor = { timestamp: number; key: string }
export type QueryLogDateRange = { start?: number; end?: number }
export type QueryLogMatch = { domain: string; client: string; outcome: 'allowed' | 'blocked' }
export type LinkedQueryLog = QueryLogMatch & { server: string; start: number; end: number }

export function parseQueryLogMatch(params: URLSearchParams): QueryLogMatch | undefined {
  const domain = params.get('domain')?.trim()
  const client = params.get('client')?.trim()
  const outcome = params.get('outcome')
  if (domain && client && (outcome === 'allowed' || outcome === 'blocked')) return { domain, client, outcome }
}

export function queryLogLink({ start, end, ...target }: LinkedQueryLog): string {
  return `#logs?${new URLSearchParams({ ...target, start: String(start), end: String(end) })}`
}

export function readQueryLogLink(hash: string): LinkedQueryLog | undefined {
  if (!hash.startsWith('#logs?')) return
  const params = new URLSearchParams(hash.slice('#logs?'.length))
  const match = parseQueryLogMatch(params)
  const server = params.get('server')
  const start = Number(params.get('start') ?? Number.NaN)
  const end = Number(params.get('end') ?? Number.NaN)
  if (match && server && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start)
    return { ...match, server, start, end }
}

export function dateInputValue(date: Date): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}

export function queryLogQuickDates(days: 3 | 7 | 30, now = new Date()): { from: string; through: string } {
  const from = new Date(now)
  from.setDate(from.getDate() - days + 1)
  return { from: dateInputValue(from), through: dateInputValue(now) }
}

// Date inputs use local calendar days. The exclusive end includes the entire final day,
// including days that are shorter or longer because of daylight saving time.
export function queryLogDateRange(from: string, through: string): QueryLogDateRange | undefined {
  const parseDate = (value: string): Date => {
    const date = new Date(`${value}T00:00:00`)
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(date.getTime()) ||
      date.getTime() < 0 ||
      date.getFullYear() !== Number(value.slice(0, 4)) ||
      date.getMonth() + 1 !== Number(value.slice(5, 7)) ||
      date.getDate() !== Number(value.slice(8, 10))
    )
      throw new Error('Enter a valid date on or after January 1, 1970.')
    return date
  }
  if (!from && !through) return undefined
  const startDate = from ? parseDate(from) : undefined
  const endDate = through ? parseDate(through) : undefined
  if (startDate && endDate && startDate > endDate) throw new Error('From date must be on or before the through date.')
  endDate?.setDate(endDate.getDate() + 1)
  return { start: startDate?.getTime(), end: endDate?.getTime() }
}

export function queryDomainName(question: QueryLogRecord): string {
  if (typeof question.name === 'string') return question.name
  if (typeof question.host === 'string') return question.host
  return ''
}

export function rankedQueryDomain(question: QueryLogRecord): string {
  return queryDomainName(question).replace(/\.$/, '').trim()
}

export function topQueryValues(values: string[], limit = 5): RankedQueryValue[] {
  const counts = new Map<string, number>()
  for (const rawValue of values) {
    const value = rawValue.trim()
    if (value && value !== '—') counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    .slice(0, limit)
}

export function queryUpstream(entry: QueryLogRecord): string {
  const upstream = entry.upstream
  if (typeof upstream === 'string') return upstream
  if (Array.isArray(upstream)) return upstream.filter((value): value is string => typeof value === 'string').join(', ')
  if (typeof upstream === 'object' && upstream !== null) {
    const record = queryRecord(upstream)
    for (const key of ['name', 'address', 'url', 'host']) {
      if (typeof record[key] === 'string') return record[key] as string
    }
  }
  return ''
}

export function mostQueriedDomain(entries: QueryLogRecord[]): string {
  const counts = new Map<string, number>()
  for (const entry of entries) {
    const question = queryRecord(entry.question)
    if (typeof question.name === 'string' && question.name)
      counts.set(question.name, (counts.get(question.name) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
}

export function queryLatencyMilliseconds(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  return parseLatencyMilliseconds(value)
}

export function parseLatencyMilliseconds(value: string | number): number | null {
  const match = /^((?:\d+(?:\.\d*)?|\.\d+))\s*(ns|us|µs|ms|s)?$/i.exec(String(value).trim())
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount)) return null
  const unit = (match[2] ?? 's').toLowerCase()
  if (unit === 'ns') return amount / 1_000_000
  if (unit === 'us' || unit === 'µs') return amount / 1_000
  if (unit === 'ms') return amount
  return amount * 1_000
}

export function queryEntryElapsed(entry: QueryLogRecord): string | null {
  const elapsedMs = entry.elapsedMs
  if (
    (typeof elapsedMs === 'string' || typeof elapsedMs === 'number') &&
    String(elapsedMs).trim() !== '' &&
    Number.isFinite(Number(elapsedMs))
  ) {
    return `${elapsedMs} ms`
  }
  // Retain support for logs cached by older versions that used AdGuard's `elapsed` field.
  return typeof entry.elapsed === 'string' || typeof entry.elapsed === 'number' ? String(entry.elapsed) : null
}

export function formatMilliseconds(milliseconds: number): string {
  if (milliseconds < 1) return `${(milliseconds * 1_000).toFixed(0)} µs`
  if (milliseconds >= 1_000) return `${(milliseconds / 1_000).toFixed(2)} s`
  return `${milliseconds.toFixed(1)} ms`
}

export type QueryLogRecord = Record<string, unknown>
export type QueryLogServerResult = {
  id: string
  name: string
  status: 'online' | 'offline'
  entries: QueryLogRecord[]
  total?: number
  checkedAt: string
  incremental?: boolean
  paged?: boolean
  nextCursor?: QueryLogCursor | null
  error?: string
  // A transport failure is not an authoritative response from SQLite.
  readFailed?: boolean
  retentionStart?: number
  accessDenied?: boolean
  timings?: QueryLogCollectionTimings
  frontendRequestMs?: number
}
export function queryRecord(value: unknown): QueryLogRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as QueryLogRecord) : {}
}

export function queryDomain(entry: QueryLogRecord): string {
  const name = queryRecord(entry.question).name
  return typeof name === 'string' ? name : ''
}

export function queryTimestamp(entry: QueryLogRecord): Date {
  const value = typeof entry.time === 'string' ? new Date(entry.time) : new Date(Number(entry.time))
  return Number.isNaN(value.getTime()) ? new Date(0) : value
}

export function queryEntryKey(entry: QueryLogRecord, serverId: string): string {
  const question = queryRecord(entry.question)
  return [serverId, entry.time, question.name, question.type, entry.client, entry.reason].join('|')
}

export function queryResult(reason: string): { label: string; className: string } {
  const value = reason.toLowerCase()
  if (value.includes('error') || value.includes('invalid')) return { label: 'Error', className: 'error' }
  if (value.includes('rewrite')) return { label: 'Rewritten', className: 'rewritten' }
  if (
    !value.includes('notfiltered') &&
    (value.includes('filtered') || value.includes('block') || value.includes('safe'))
  )
    return { label: 'Blocked', className: 'blocked' }
  if (value.includes('cached')) return { label: 'Cached', className: 'cached' }
  if (value.includes('whitelist') || value.includes('allowlist') || value.includes('notfiltered'))
    return { label: 'Allowed', className: 'allowed' }
  return { label: reason ? reason.replaceAll('_', ' ') : 'Processed', className: 'processed' }
}

export function serverColor(serverId: string, serverIds: string[]): string {
  const orderedIds = [...new Set([...serverIds, serverId])].sort((left, right) => left.localeCompare(right))
  const colorIndex = orderedIds.indexOf(serverId)
  const hue = (220 + (colorIndex * 360) / orderedIds.length) % 360
  return `hsl(${hue} 68% 48%)`
}

export function formatQueryLatency(value: string): string {
  const milliseconds = parseLatencyMilliseconds(value)
  if (milliseconds === null) return value
  return formatMilliseconds(milliseconds)
}
