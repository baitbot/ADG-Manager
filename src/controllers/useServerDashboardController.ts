import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fetchDashboardSummary } from '../api/queryLogs'
import type { DataControllerOptions } from '../models/config'
import type { DashboardServerStatus, DashboardSnapshot } from '../models/dashboard'
import { usePerformanceMetricsReporter } from './usePerformanceMetrics'

const hourMilliseconds = 60 * 60 * 1_000
const minuteMilliseconds = 60_000

export function useServerDashboardController({ config, status, hasManagerSession }: DataControllerOptions) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null)
  const [serverStatuses, setServerStatuses] = useState<DashboardServerStatus[]>([])
  const [processedServers, setProcessedServers] = useState(0)
  const hasStatisticsRef = useRef(false)
  const reportPerformanceMetrics = usePerformanceMetricsReporter()
  const [loading, setLoading] = useState(false)
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null)
  const [fetchError, setFetchError] = useState('')
  const requestInProgress = useRef(false)
  const requestGeneration = useRef(0)
  const requestAbort = useRef<AbortController | null>(null)

  const invalidateReads = useCallback(() => {
    requestGeneration.current += 1
    requestAbort.current?.abort()
    requestAbort.current = null
    requestInProgress.current = false
    setLoading(false)
  }, [])

  useEffect(
    () => () => {
      requestGeneration.current += 1
      requestAbort.current?.abort()
    },
    [],
  )

  useEffect(() => {
    if (hasManagerSession && status === 'ready') return
    invalidateReads()
    setSnapshot(null)
    hasStatisticsRef.current = false
    setServerStatuses([])
    setProcessedServers(0)
    setLastUpdated(null)
    setFetchError('')
  }, [status, hasManagerSession, invalidateReads])

  // biome-ignore lint/correctness/useExhaustiveDependencies: server changes invalidate pending reads even when IDs are unchanged.
  useEffect(() => {
    invalidateReads()
    setSnapshot(null)
    hasStatisticsRef.current = false
    setServerStatuses([])
    setProcessedServers(0)
    setLastUpdated(null)
    setFetchError('')
  }, [config.servers, invalidateReads])

  const refresh = useCallback(async () => {
    if (requestInProgress.current || status !== 'ready' || !hasManagerSession || !config.servers.some((server) => server.enabled)) return
    requestInProgress.current = true
    const generation = requestGeneration.current
    const abort = new AbortController()
    requestAbort.current = abort
    const preserveStatistics = hasStatisticsRef.current
    setProcessedServers(0)
    setLoading(true)
    try {
      const result = await fetchDashboardSummary(abort.signal, (partial, statuses) => {
        if (generation !== requestGeneration.current) return
        setServerStatuses(statuses)
        setProcessedServers(partial.servers.length)
        if (!preserveStatistics) {
          setSnapshot(partial)
          if (partial.servers.length) hasStatisticsRef.current = true
        }
      })
      if (generation !== requestGeneration.current) return
      if ('error' in result) {
        if (result.accessDenied) {
          invalidateReads()
          reportPerformanceMetrics?.clear()
          setSnapshot(null)
          hasStatisticsRef.current = false
          setServerStatuses([])
          setProcessedServers(0)
          setLastUpdated(null)
          setFetchError('Manager authentication is required. Reconnect in Settings.')
        } else {
          // A failed manager read says nothing about AdGuard availability.
          setFetchError(result.error)
        }
        return
      }
      reportPerformanceMetrics?.report(result.servers.flatMap((source) =>
        source.status === 'checking' ? [] : [{ ...source, status: source.status, frontendRequestMs: result.frontendRequestMs }],
      ))
      setSnapshot(result)
      hasStatisticsRef.current = result.servers.length > 0
      setFetchError('')
      setLastUpdated(new Date())
    } catch (error) {
      if (generation === requestGeneration.current)
        setFetchError(error instanceof Error ? error.message : 'Could not read dashboard statistics.')
    } finally {
      if (requestAbort.current === abort) {
        requestAbort.current = null
        requestInProgress.current = false
        setLoading(false)
      }
    }
  }, [config.servers, status, hasManagerSession, invalidateReads, reportPerformanceMetrics])

  useEffect(() => {
    if (status !== 'ready') return
    void refresh()
    const interval = window.setInterval(() => void refresh(), 15_000)
    return () => window.clearInterval(interval)
  }, [refresh, status])

  const traffic = useMemo(() => {
    const now = new Date(snapshot?.range.end ?? Date.now())
    // Elapsed hours preserve both occurrences of an hour during a DST fallback.
    const currentHour = now.getTime() - ((now.getMinutes() * 60 + now.getSeconds()) * 1_000 + now.getMilliseconds())
    const hourStarts = Array.from({ length: 24 }, (_, index) => new Date(currentHour - (23 - index) * hourMilliseconds))
    const firstHour = hourStarts[0].getTime()
    const minuteStarts = Array.from({ length: 24 * 60 }, (_, index) => new Date(firstHour + index * minuteMilliseconds))
    const sources = new Map(snapshot?.servers.map((source) => [source.id, source]))
    const serverRows = config.servers.map((server) => {
      const source = sources.get(server.id)
      const hourlyRequests = new Array<number>(24).fill(0)
      const minuteRequests = new Array<number>(24 * 60).fill(0)
      for (const [timestamp, count] of source?.metrics.minuteCounts ?? []) {
        const index = Math.floor((timestamp - firstHour) / minuteMilliseconds)
        if (index < 0 || index >= minuteRequests.length) continue
        minuteRequests[index] += count
        hourlyRequests[Math.floor(index / 60)] += count
      }
      return {
        server,
        source,
        minuteRequests,
        metrics: {
          hourlyRequests,
          recentRequests: source?.metrics.requestCount ?? 0,
          blockedRequests: source?.metrics.blockedCount ?? 0,
          topDomain: source?.metrics.topDomain ?? '',
        },
      }
    })
    const enabled = serverRows.filter(({ server, source }) => server.enabled && source)
    return {
      hourStarts,
      minuteStarts,
      serverRows,
      serverIds: config.servers.map((server) => server.id),
      series: enabled.map(({ server, metrics }) => ({ id: server.id, name: server.name || server.id, values: metrics.hourlyRequests })),
      minuteSeries: enabled.map(({ server, minuteRequests }) => ({ id: server.id, name: server.name || server.id, values: minuteRequests })),
    }
  }, [snapshot, config.servers])
  const serverRows = useMemo(() => {
    const statuses = new Map(serverStatuses.map((source) => [source.id, source]))
    return traffic.serverRows.map((row) => ({
      ...row,
      collection: statuses.get(row.server.id) ?? row.source,
    }))
  }, [traffic.serverRows, serverStatuses])
  const totals = snapshot?.totals
  const onlineCount = serverRows.filter(({ server, collection }) => server.enabled && collection?.status === 'online').length
  const enabledCount = config.servers.filter((server) => server.enabled).length
  const loadedServerCount = snapshot?.servers.length ?? 0
  const hasStatistics = loadedServerCount > 0 || enabledCount === 0
  const statisticsComplete = loadedServerCount === enabledCount
  let updateMessage = 'Waiting for first check'
  if (fetchError && lastUpdated) updateMessage = 'Refresh unavailable · showing cached statistics'
  else if (fetchError && !statisticsComplete) updateMessage = `${loadedServerCount} of ${enabledCount} servers loaded · statistics incomplete`
  else if (loading) updateMessage = `Loading statistics · ${processedServers} of ${enabledCount} servers loaded`
  else if (lastUpdated) updateMessage = `Updated ${lastUpdated.toLocaleTimeString()}`

  return {
    ...traffic,
    serverRows,
    loading,
    lastUpdated,
    fetchError,
    refresh,
    requestCount: totals?.requestCount ?? 0,
    blockedCount: totals?.blockedCount ?? 0,
    latencyCount: totals?.latencyCount ?? 0,
    topDomains: totals?.topDomains ?? [],
    topClientIps: totals?.topClientIps ?? [],
    topUpstreams: totals?.topUpstreams ?? [],
    topBlockedDomains: totals?.topBlockedDomains ?? [],
    topBlockedClientIps: totals?.topBlockedClientIps ?? [],
    topAllowedDomains: totals?.topAllowedDomains ?? [],
    topAllowedClientIps: totals?.topAllowedClientIps ?? [],
    rankingScope: snapshot && { range: snapshot.range, serverIds: snapshot.servers.map(({ id }) => id) },
    averageLatency: totals?.latencyCount ? totals.latencyTotal / totals.latencyCount : null,
    onlineCount,
    enabledCount,
    loadedServerCount,
    hasStatistics,
    statisticsComplete,
    hasCollectionStatus: serverStatuses.length > 0 || enabledCount === 0,
    updateMessage,
    initialLoading: status === 'loading',
  }
}
