import type { QueryLogCollectionTimings } from './performance'
import type { QueryLogRecord, RankedQueryValue } from './queryLogs'

export type DashboardCounts = {
  requestCount: number
  blockedCount: number
  latencyCount: number
  latencyTotal: number
}

export type DashboardServerMetrics = DashboardCounts & {
  topDomain: string
  // Sparse absolute minute buckets; never raw DNS records.
  minuteCounts: [number, number][]
}

export type DashboardTotals = DashboardCounts & {
  topDomains: RankedQueryValue[]
  topClientIps: RankedQueryValue[]
  topUpstreams: RankedQueryValue[]
  topBlockedDomains: RankedQueryValue[]
  topBlockedClientIps: RankedQueryValue[]
  topAllowedDomains: RankedQueryValue[]
  topAllowedClientIps: RankedQueryValue[]
}

export type DashboardServerResult = {
  id: string
  name: string
  status: 'online' | 'offline' | 'checking'
  checkedAt: string
  error?: string
  timings?: QueryLogCollectionTimings
  metrics: DashboardServerMetrics
}

export type DashboardSnapshot = {
  range: { start: number; end: number }
  servers: DashboardServerResult[]
  totals: DashboardTotals
  frontendRequestMs?: number
}

export type DashboardRankingTarget = {
  kind: 'domain' | 'client'
  outcome: 'blocked' | 'allowed'
  value: string
}

export type DashboardRankingScope = {
  range: DashboardSnapshot['range']
  serverIds: string[]
}

export type DashboardRankingRequest = {
  serverId: string
  serverName: string
  entry: QueryLogRecord
}

export type DashboardServerStatus = Omit<DashboardServerResult, 'metrics'>

export type DashboardEvent =
  | { type: 'status'; range: DashboardSnapshot['range']; servers: DashboardServerStatus[] }
  | { type: 'server'; server: DashboardServerResult; totals: DashboardTotals }
  | { type: 'complete' }

export function emptyDashboardTotals(): DashboardTotals {
  return {
    requestCount: 0,
    blockedCount: 0,
    latencyCount: 0,
    latencyTotal: 0,
    topDomains: [],
    topClientIps: [],
    topUpstreams: [],
    topBlockedDomains: [],
    topBlockedClientIps: [],
    topAllowedDomains: [],
    topAllowedClientIps: [],
  }
}
