import { startTransition, useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { fetchOlderQueryLogPage, fetchQueryLogServer } from '../api/queryLogs'
import type { DataControllerOptions } from '../models/config'
import { appendOlderQueryLogPages, mergeQueryLogSource } from '../models/queryLogFeed'
import { queryEntryKey, queryTimestamp } from '../models/queryLogs'
import type { LinkedQueryLog, QueryLogCursor, QueryLogDateRange, QueryLogServerResult } from '../models/queryLogs'
import { usePerformanceMetricsReporter } from './usePerformanceMetrics'

const queryLogPollIntervalMs = 1_000
const queryLogFullRefreshIntervalMs = 60_000
const queryLogDataPageSize = 500
const queryArrivalDurationMs = 2_400
const queryArrivalHighlightLimit = 20

export function useQueryLogController(
  { config, status, hasManagerSession }: DataControllerOptions,
  live: boolean,
  dateRange?: QueryLogDateRange,
  linkedQuery?: LinkedQueryLog,
) {
  const [sources, setSources] = useState<QueryLogServerResult[]>([])
  const reportPerformanceMetrics = usePerformanceMetricsReporter()
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const [loading, setLoading] = useState(false)
  const [fetchError, setFetchError] = useState('')
  const requestInProgress = useRef(false)
  const knownEntryKeys = useRef(new Map<string, Set<string>>())
  const latestQueryTimestamps = useRef(new Map<string, number>())
  const lastFullQueryLogRefresh = useRef(new Map<string, number>())
  const olderQueryLogCursors = useRef(new Map<string, QueryLogCursor | null>())
  const firstPageCursors = useRef(new Map<string, QueryLogCursor | null>())
  const loadingOlderLogsRef = useRef(false)
  const queryLogGeneration = useRef(0)
  const readAbortController = useRef(new AbortController())
  const [newEntryKeys, setNewEntryKeys] = useState<Map<string, number>>(new Map())

  const resetQueryLogFeed = useCallback(() => {
    queryLogGeneration.current += 1
    readAbortController.current.abort()
    readAbortController.current = new AbortController()
    requestInProgress.current = false
    loadingOlderLogsRef.current = false
    setLoading(false)
    setFetchError('')
    setSources([])
    setLastUpdated(null)
    setNewEntryKeys(new Map())
    knownEntryKeys.current.clear()
    latestQueryTimestamps.current.clear()
    lastFullQueryLogRefresh.current.clear()
    olderQueryLogCursors.current.clear()
    firstPageCursors.current.clear()
  }, [])

  const rejectManagerAccess = useCallback(() => {
    resetQueryLogFeed()
    reportPerformanceMetrics?.clear()
    setFetchError('Manager authentication is required. Reconnect in Settings.')
  }, [resetQueryLogFeed, reportPerformanceMetrics])

  useEffect(
    () => () => {
      queryLogGeneration.current += 1
      readAbortController.current.abort()
    },
    [],
  )

  useEffect(() => {
    if (hasManagerSession && status === 'ready') return
    resetQueryLogFeed()
  }, [status, hasManagerSession, resetQueryLogFeed])

  // biome-ignore lint/correctness/useExhaustiveDependencies: config and link changes invalidate pending reads and cached cursors.
  useEffect(() => {
    resetQueryLogFeed()
  }, [config.servers, config.query_log_retention_days, linkedQuery, resetQueryLogFeed])

  const refresh = useCallback(async () => {
    if (requestInProgress.current || status !== 'ready' || !hasManagerSession) return
    const generation = queryLogGeneration.current
    const signal = readAbortController.current.signal
    requestInProgress.current = true
    setLoading(true)
    setFetchError('')
    try {
      const enabledServers = config.servers.filter(
        (server) => server.enabled && (!linkedQuery || server.id === linkedQuery.server),
      )
      const enabledIds = new Set(enabledServers.map((server) => server.id))
      for (const serverId of latestQueryTimestamps.current.keys()) {
        if (!enabledIds.has(serverId)) {
          latestQueryTimestamps.current.delete(serverId)
          lastFullQueryLogRefresh.current.delete(serverId)
          olderQueryLogCursors.current.delete(serverId)
          firstPageCursors.current.delete(serverId)
          knownEntryKeys.current.delete(serverId)
        }
      }
      setSources((current) => current.filter((source) => enabledIds.has(source.id)))
      const results = await Promise.all(
        enabledServers.map(async (server) => {
          const now = Date.now()
          const lastFullRefresh = lastFullQueryLogRefresh.current.get(server.id) ?? 0
          const since =
            now - lastFullRefresh < queryLogFullRefreshIntervalMs
              ? latestQueryTimestamps.current.get(server.id)
              : undefined
          const result = await fetchQueryLogServer(server, since, queryLogDataPageSize, dateRange, signal, linkedQuery)
          if (generation !== queryLogGeneration.current) return result
          if (result.accessDenied) {
            rejectManagerAccess()
            return result
          }
          if (result.readFailed) return result
          if (result.incremental) {
            const latestTimestamp = result.entries.reduce(
              (latest, entry) => Math.max(latest, queryTimestamp(entry).getTime()),
              latestQueryTimestamps.current.get(server.id) ?? 0,
            )
            latestQueryTimestamps.current.set(server.id, latestTimestamp)
          } else {
            latestQueryTimestamps.current.set(
              server.id,
              result.entries.reduce((latest, entry) => Math.max(latest, queryTimestamp(entry).getTime()), 0),
            )
            lastFullQueryLogRefresh.current.set(server.id, now)
            if (result.paged) {
              const nextCursor = result.nextCursor ?? null
              const previousFirstCursor = firstPageCursors.current.get(server.id)
              // A changing first-page boundary may expose a backfilled gap.
              // Rescan it rather than assuming prior loaded pages are contiguous.
              if (
                previousFirstCursor?.timestamp !== nextCursor?.timestamp ||
                previousFirstCursor?.key !== nextCursor?.key ||
                !firstPageCursors.current.has(server.id)
              )
                olderQueryLogCursors.current.set(server.id, nextCursor)
              firstPageCursors.current.set(server.id, nextCursor)
            }
          }
          return result
        }),
      )
      if (generation !== queryLogGeneration.current) return
      reportPerformanceMetrics?.report(results)
      startTransition(() => {
        for (const result of results) rememberQueryLogEntries(result, knownEntryKeys.current, setNewEntryKeys)
        setSources((current) =>
          generation === queryLogGeneration.current
            ? results.reduce((sources, result) => mergeQueryLogSource(sources, result), current)
            : current,
        )
      })
      setLastUpdated(new Date())
    } catch (error) {
      if (generation !== queryLogGeneration.current) return
      setFetchError(error instanceof Error ? error.message : 'Could not fetch query logs.')
    } finally {
      if (generation === queryLogGeneration.current) {
        requestInProgress.current = false
        setLoading(false)
      }
    }
  }, [config.servers, status, hasManagerSession, dateRange, linkedQuery, rejectManagerAccess, reportPerformanceMetrics])

  useEffect(() => {
    if (status !== 'ready') return
    void refresh()
    if (!live || !hasManagerSession) return
    const interval = window.setInterval(() => void refresh(), queryLogPollIntervalMs)
    return () => window.clearInterval(interval)
  }, [live, refresh, status, hasManagerSession])

  useEffect(() => {
    if (newEntryKeys.size === 0) return
    const nextExpiry = Math.min(...newEntryKeys.values()) + queryArrivalDurationMs
    const timeout = window.setTimeout(
      () => {
        const now = Date.now()
        setNewEntryKeys(
          (current) => new Map([...current].filter(([, arrivedAt]) => now - arrivedAt < queryArrivalDurationMs)),
        )
      },
      Math.max(0, nextExpiry - Date.now()),
    )
    return () => window.clearTimeout(timeout)
  }, [newEntryKeys])

  const loadOlderLogs = useCallback(async () => {
    if (loadingOlderLogsRef.current || status !== 'ready' || !hasManagerSession) return
    const generation = queryLogGeneration.current
    const signal = readAbortController.current.signal
    const servers = config.servers.filter(
      (server) =>
        server.enabled &&
        (!linkedQuery || server.id === linkedQuery.server) &&
        olderQueryLogCursors.current.get(server.id),
    )
    if (servers.length === 0) return
    loadingOlderLogsRef.current = true
    try {
      const results = await Promise.all(
        servers.map(async (server) => {
          const cursor = olderQueryLogCursors.current.get(server.id)
          if (!cursor) return null
          const result = await fetchOlderQueryLogPage(
            server,
            cursor,
            queryLogDataPageSize,
            dateRange,
            signal,
            linkedQuery,
          )
          if (generation !== queryLogGeneration.current) return null
          if (result.accessDenied) {
            rejectManagerAccess()
            return null
          }
          // A full refresh can schedule a rescan while this older request is
          // pending. Discard the obsolete response, not the new boundary.
          if (olderQueryLogCursors.current.get(server.id) !== cursor) return null
          olderQueryLogCursors.current.set(server.id, result.nextCursor ?? null)
          return result
        }),
      )
      if (generation !== queryLogGeneration.current) return
      const pages = results.filter((result): result is QueryLogServerResult => result !== null)
      reportPerformanceMetrics?.report(pages)
      setFetchError(pages.flatMap((page) => (page.error ? [`${page.name}: ${page.error}`] : [])).join(' '))
      startTransition(() =>
        setSources((current) =>
          generation === queryLogGeneration.current ? appendOlderQueryLogPages(current, pages) : current,
        ),
      )
    } finally {
      if (generation === queryLogGeneration.current) loadingOlderLogsRef.current = false
    }
  }, [config.servers, dateRange, linkedQuery, status, hasManagerSession, rejectManagerAccess, reportPerformanceMetrics])

  return {
    sources,
    lastUpdated,
    loading,
    fetchError,
    newEntryKeys,
    resetQueryLogFeed,
    loadOlderLogs,
    initialLoading:
      status === 'loading' ||
      (status === 'ready' &&
        hasManagerSession &&
        config.servers.some((server) => server.enabled) &&
        !lastUpdated &&
        !fetchError),
  }
}

function rememberQueryLogEntries(
  result: QueryLogServerResult,
  knownEntryKeys: Map<string, Set<string>>,
  setNewEntryKeys: Dispatch<SetStateAction<Map<string, number>>>,
): void {
  const resultKeys = result.entries.map((entry) => queryEntryKey(entry, result.id))
  const knownKeys = knownEntryKeys.get(result.id)
  if (!knownKeys) {
    knownEntryKeys.set(result.id, new Set(resultKeys))
    return
  }
  if (result.status !== 'online') return
  const incomingKeys = resultKeys.filter((key) => !knownKeys.has(key))
  if (incomingKeys.length) {
    const arrivedAt = Date.now()
    setNewEntryKeys(
      (current) =>
        new Map([
          ...current,
          ...incomingKeys.slice(0, queryArrivalHighlightLimit).map((key) => [key, arrivedAt] as const),
        ]),
    )
  }
  // The API returns all retained records; a capped cache would replay old highlights.
  knownEntryKeys.set(result.id, new Set(resultKeys))
}
