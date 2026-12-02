import { queryEntryKey, queryTimestamp } from './queryLogs'
import type { QueryLogRecord, QueryLogServerResult } from './queryLogs'

function retainQueryLogs(entries: QueryLogRecord[], retentionStart: number): QueryLogRecord[] {
  return entries.filter((entry) => queryTimestamp(entry).getTime() >= retentionStart)
}

function hasSameMetadata(
  previous: QueryLogServerResult | undefined,
  result: QueryLogServerResult,
  total: number | undefined,
  retentionStart: number | undefined,
): boolean {
  return (
    previous?.name === result.name &&
    previous?.status === result.status &&
    previous?.total === total &&
    previous?.error === result.error &&
    previous?.readFailed === result.readFailed &&
    previous?.retentionStart === retentionStart
  )
}

function hasUnchangedIncrementalResult(
  previous: QueryLogServerResult | undefined,
  result: QueryLogServerResult,
  retainedEntries: QueryLogRecord[],
  total: number | undefined,
  retentionStart: number | undefined,
): boolean {
  return (
    result.incremental === true &&
    result.entries.length === 0 &&
    retainedEntries.length === previous?.entries.length &&
    hasSameMetadata(previous, result, total, retentionStart)
  )
}

function mergeSourceEntries(
  previous: QueryLogServerResult | undefined,
  result: QueryLogServerResult,
  total: number | undefined,
  completePage: boolean,
  retainedEntries: QueryLogRecord[],
  incomingEntries: QueryLogRecord[],
): QueryLogRecord[] {
  if (result.readFailed) return previous?.entries ?? []
  if (total === 0) return []
  if (completePage) return incomingEntries
  if (result.incremental || result.paged) return mergeQueryLogEntries(retainedEntries, incomingEntries, result.id)
  return incomingEntries
}

function hasUnchangedEntries(
  previous: QueryLogServerResult | undefined,
  result: QueryLogServerResult,
  entries: QueryLogRecord[],
  retainedEntries: QueryLogRecord[],
  incomingEntries: QueryLogRecord[],
  total: number | undefined,
  completePage: boolean,
): boolean {
  if (!result.readFailed && total === 0) return previous?.entries.length === 0
  if (result.readFailed) return true
  if (result.incremental || (result.paged && !completePage)) {
    if (retainedEntries.length !== previous?.entries.length) return false
    const existingByKey = new Map(previous?.entries.map((entry) => [queryEntryKey(entry, result.id), entry]))
    return incomingEntries.every((entry) => {
      const existing = existingByKey.get(queryEntryKey(entry, result.id))
      return existing !== undefined && JSON.stringify(existing) === JSON.stringify(entry)
    })
  }
  if (!previous) return false
  return (
    previous.entries.length === entries.length &&
    previous.entries.every((entry, index) => JSON.stringify(entry) === JSON.stringify(entries[index]))
  )
}

export function mergeQueryLogSource(
  current: QueryLogServerResult[],
  result: QueryLogServerResult,
): QueryLogServerResult[] {
  const previous = current.find((source) => source.id === result.id)
  const total = result.readFailed ? previous?.total : (result.total ?? previous?.total)
  const retentionStart =
    result.retentionStart === undefined
      ? previous?.retentionStart
      : Math.max(previous?.retentionStart ?? 0, result.retentionStart)
  const retainedEntries =
    retentionStart === undefined || result.readFailed
      ? (previous?.entries ?? [])
      : retainQueryLogs(previous?.entries ?? [], retentionStart)
  const completePage =
    result.paged === true && !result.incremental && result.total !== undefined && result.total <= result.entries.length
  const incomingEntries =
    retentionStart === undefined || result.readFailed
      ? result.entries
      : retainQueryLogs(result.entries, retentionStart)
  const sameMetadata = hasSameMetadata(previous, result, total, retentionStart)
  if (hasUnchangedIncrementalResult(previous, result, retainedEntries, total, retentionStart)) return current

  const entries = mergeSourceEntries(previous, result, total, completePage, retainedEntries, incomingEntries)
  if (
    sameMetadata &&
    hasUnchangedEntries(previous, result, entries, retainedEntries, incomingEntries, total, completePage)
  )
    return current
  const { incremental: _incremental, paged: _paged, nextCursor: _nextCursor, ...source } = result
  return [...current.filter((item) => item.id !== result.id), { ...source, entries, total, retentionStart }]
}

export function mergeQueryLogEntries(
  existing: QueryLogRecord[],
  incoming: QueryLogRecord[],
  serverId: string,
): QueryLogRecord[] {
  if (incoming.length === 0) return existing
  const entries = new Map(existing.map((entry) => [queryEntryKey(entry, serverId), entry]))
  for (const entry of incoming) entries.set(queryEntryKey(entry, serverId), entry)
  return [...entries.values()]
}

export function appendOlderQueryLogPages(
  current: QueryLogServerResult[],
  pages: QueryLogServerResult[],
): QueryLogServerResult[] {
  return pages.reduce((sources, page) => {
    const previous = sources.find((source) => source.id === page.id)
    if (!previous) return sources
    if (page.total === 0 && !page.readFailed)
      return sources.map((source) => (source.id === page.id ? { ...source, ...page, entries: [] } : source))
    if (page.readFailed) return sources
    const retentionStart = Math.max(previous.retentionStart ?? 0, page.retentionStart ?? 0)
    const retained = retainQueryLogs(previous.entries, retentionStart)
    const incoming = retainQueryLogs(page.entries, retentionStart)
    const entries = mergeQueryLogEntries(retained, incoming, page.id)
    const total = page.total ?? previous.total
    if (
      entries.length === previous.entries.length &&
      total === previous.total &&
      retentionStart === previous.retentionStart &&
      entries.every((entry, index) => entry === previous.entries[index])
    )
      return sources
    return sources.map((source) => (source.id === page.id ? { ...source, entries, total, retentionStart } : source))
  }, current)
}
