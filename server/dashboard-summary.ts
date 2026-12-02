import { isIP } from 'node:net'
import type { DashboardCounts, DashboardRankingTarget, DashboardServerMetrics, DashboardTotals } from '../src/models/dashboard'
import { emptyDashboardTotals } from '../src/models/dashboard'
import {
  queryEntryElapsed,
  queryLatencyMilliseconds,
  queryRecord,
  queryResult,
  queryTimestamp,
  queryUpstream,
  rankedQueryDomain,
} from '../src/models/queryLogs'
import type { QueryLogMatch, QueryLogRecord, RankedQueryValue } from '../src/models/queryLogs'

function emptyCounts(): DashboardCounts {
  return { requestCount: 0, blockedCount: 0, latencyCount: 0, latencyTotal: 0 }
}

function addValue(counts: Map<string, number>, value: string): void {
  const trimmed = value.trim()
  if (trimmed && trimmed !== '—') counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1)
}

function rankValues(counts: Map<string, number>): RankedQueryValue[] {
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((left, right) => right.count - left.count || left.value.localeCompare(right.value))
    .slice(0, 5)
}

type DashboardSummarySource = { id: string; entries: Iterable<QueryLogRecord> }

type QueryRanking = {
  domains: Map<string, number>
  clients: Map<string, number>
}

type DashboardSummaryRanking = QueryRanking & {
  blocked: QueryRanking
  allowed: QueryRanking
  upstreams: Map<string, number>
}

function resultOutcome(entry: QueryLogRecord): string {
  return queryResult(typeof entry.reason === 'string' ? entry.reason : '').className
}

function rankingClient(entry: QueryLogRecord): string {
  return typeof entry.client === 'string' ? entry.client.trim() : ''
}

export function matchesDashboardRanking(entry: QueryLogRecord, target: DashboardRankingTarget): boolean {
  if (resultOutcome(entry) !== target.outcome) return false
  return target.value === (target.kind === 'domain' ? rankedQueryDomain(queryRecord(entry.question)) : rankingClient(entry))
}

export function matchesQueryLog(entry: QueryLogRecord, match: QueryLogMatch): boolean {
  return rankingClient(entry) === match.client &&
    matchesDashboardRanking(entry, { kind: 'domain', value: match.domain, outcome: match.outcome })
}

function addDashboardEntry(
  entry: QueryLogRecord,
  range: { start: number; end: number },
  metrics: DashboardServerMetrics,
  minutes: Map<number, number>,
  serverDomains: Map<string, number>,
  ranking: DashboardSummaryRanking,
): void {
  const timestamp = queryTimestamp(entry).getTime()
  if (timestamp < range.start || timestamp >= range.end) return

  metrics.requestCount += 1
  const minute = Math.floor(timestamp / 60_000) * 60_000
  minutes.set(minute, (minutes.get(minute) ?? 0) + 1)
  const outcome = resultOutcome(entry)
  if (outcome === 'blocked') metrics.blockedCount += 1

  const latency = queryLatencyMilliseconds(queryEntryElapsed(entry))
  if (latency !== null) {
    metrics.latencyCount += 1
    metrics.latencyTotal += latency
  }

  const question = queryRecord(entry.question)
  const domain = rankedQueryDomain(question)
  const client = rankingClient(entry)
  addValue(ranking.domains, domain)
  addValue(ranking.clients, client)
  if (outcome === 'blocked' || outcome === 'allowed') {
    addValue(ranking[outcome].domains, domain)
    if (isIP(client)) addValue(ranking[outcome].clients, client)
  }
  addValue(ranking.upstreams, queryUpstream(entry))
  if (typeof question.name === 'string' && question.name) {
    serverDomains.set(question.name, (serverDomains.get(question.name) ?? 0) + 1)
  }
}

function topDomain(counts: Map<string, number>): string {
  let domain = ''
  let highestCount = 0
  for (const [value, count] of counts) {
    if (count <= highestCount) continue
    domain = value
    highestCount = count
  }
  return domain
}

function summarizeSource(
  source: DashboardSummarySource,
  range: { start: number; end: number },
  ranking: DashboardSummaryRanking,
): DashboardServerMetrics {
  const metrics: DashboardServerMetrics = { ...emptyCounts(), topDomain: '', minuteCounts: [] }
  const minutes = new Map<number, number>()
  const serverDomains = new Map<string, number>()
  for (const entry of source.entries) addDashboardEntry(entry, range, metrics, minutes, serverDomains, ranking)
  metrics.topDomain = topDomain(serverDomains)
  metrics.minuteCounts = [...minutes].sort(([left], [right]) => left - right)
  return metrics
}

export function* dashboardSummaries(
  sources: Iterable<DashboardSummarySource>,
  range: { start: number; end: number },
): Generator<{ server: { id: string; metrics: DashboardServerMetrics }; totals: DashboardTotals }> {
  const totals = emptyDashboardTotals()
  const ranking: DashboardSummaryRanking = {
    domains: new Map(),
    clients: new Map(),
    blocked: { domains: new Map(), clients: new Map() },
    allowed: { domains: new Map(), clients: new Map() },
    upstreams: new Map(),
  }
  for (const source of sources) {
    const metrics = summarizeSource(source, range, ranking)
    totals.requestCount += metrics.requestCount
    totals.blockedCount += metrics.blockedCount
    totals.latencyCount += metrics.latencyCount
    totals.latencyTotal += metrics.latencyTotal
    yield {
      server: { id: source.id, metrics },
      totals: {
        ...totals,
        topDomains: rankValues(ranking.domains),
        topClientIps: rankValues(ranking.clients),
        topUpstreams: rankValues(ranking.upstreams),
        topBlockedDomains: rankValues(ranking.blocked.domains),
        topBlockedClientIps: rankValues(ranking.blocked.clients),
        topAllowedDomains: rankValues(ranking.allowed.domains),
        topAllowedClientIps: rankValues(ranking.allowed.clients),
      },
    }
  }
}

export function summarizeDashboard(
  sources: Iterable<DashboardSummarySource>,
  range: { start: number; end: number },
): { servers: { id: string; metrics: DashboardServerMetrics }[]; totals: DashboardTotals } {
  const servers: { id: string; metrics: DashboardServerMetrics }[] = []
  let totals = emptyDashboardTotals()
  for (const update of dashboardSummaries(sources, range)) {
    servers.push(update.server)
    totals = update.totals
  }
  return { servers, totals }
}
