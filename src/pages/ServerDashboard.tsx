import { AlertCircle, Activity, Gauge, RefreshCw, Server, Settings, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { DataPageProps } from '../models/config'
import { useServerDashboardController } from '../controllers/useServerDashboardController'
import { DashboardSkeleton, LoadingStatus } from '../components/LoadingSkeletons'
import { Skeleton } from '../components/Skeleton'
import { Sparkline, StatCard, TopValuesCard, TrafficChart } from '../components/DashboardVisuals'
import { DashboardRankingDetails } from '../components/DashboardRankingDetails'
import type { DashboardRankingScope, DashboardRankingTarget } from '../models/dashboard'
import { formatMilliseconds, serverColor } from '../queryLogs'

type DashboardData = ReturnType<typeof useServerDashboardController>
type ServerRow = DashboardData['serverRows'][number]
type ServerHealth = 'disabled' | 'unknown' | 'checking' | 'online' | 'offline'

export function ServerDashboard({ config, status, error, hasManagerSession, onOpenSettings }: Readonly<DataPageProps>) {
  const dashboard = useServerDashboardController({ config, status, hasManagerSession })
  return (
    <ServerDashboardView
      config={config}
      status={status}
      error={error}
      hasManagerSession={hasManagerSession}
      onOpenSettings={onOpenSettings}
      dashboard={dashboard}
    />
  )
}

function ServerDashboardView({
  config,
  status,
  error,
  hasManagerSession,
  onOpenSettings,
  dashboard,
}: Readonly<DataPageProps & { dashboard: DashboardData }>) {
  const pendingValue = dashboard.loading
    ? <><span className="sr-only">Loading statistics</span><Skeleton style={{ width: 80, height: 24, margin: 0 }} /></>
    : '—'

  return (
    <>
      <DashboardHeading loading={dashboard.loading} canRefresh={status === 'ready' && hasManagerSession} onRefresh={dashboard.refresh} />
      <LoadingStatus
        loading={dashboard.initialLoading || dashboard.loading}
        label={dashboard.initialLoading ? 'Loading DNS server statistics…' : dashboard.updateMessage}
      />
      {dashboard.initialLoading && <DashboardSkeleton />}
      <DashboardStatusMessages
        config={config}
        status={status}
        error={error}
        hasManagerSession={hasManagerSession}
        onOpenSettings={onOpenSettings}
      />
      {status === 'ready' && config.servers.length > 0 && !dashboard.initialLoading && (
        <ServerDashboardContent
          config={config}
          dashboard={dashboard}
          pendingValue={pendingValue}
        />
      )}
    </>
  )
}

function DashboardHeading({
  loading,
  canRefresh,
  onRefresh,
}: Readonly<{ loading: boolean; canRefresh: boolean; onRefresh: () => Promise<void> }>) {
  return (
    <section className="page-heading">
      <div>
        <div className="eyebrow">
          <span className="eyebrow-line" /> INFRASTRUCTURE
        </div>
        <h1>DNS servers</h1>
        <p>Health, traffic, and query trends across your AdGuard Home instances.</p>
      </div>
      <div className="dashboard-heading-status">
        <span className="feed-indicator is-live">
          <i /> AUTO-REFRESH · 15 SEC
        </span>
        <button
          type="button"
          className="button button-quiet"
          onClick={() => void onRefresh()}
          disabled={loading || !canRefresh}
          aria-busy={loading}
        >
          <RefreshCw size={13} className={loading ? 'refresh-spinning' : ''} />
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
    </section>
  )
}

function DashboardStatusMessages({
  config,
  status,
  error,
  hasManagerSession,
  onOpenSettings,
}: Readonly<Pick<DataPageProps, 'config' | 'status' | 'error' | 'hasManagerSession' | 'onOpenSettings'>>) {
  const tokenMessage = status === 'needs-token'
    ? error || 'Enter the manager token in Settings to view server statistics.'
    : 'Enter the manager\'s CONFIG_WRITE_TOKEN in Settings to view DNS logs and server statistics.'
  return (
    <>
      {status === 'error' && (
        <div className="dashboard-message">
          <AlertCircle size={20} />
          <strong>Could not load server configuration</strong>
          <span>{error}</span>
        </div>
      )}
      {(status === 'needs-token' || (status === 'ready' && !hasManagerSession)) && (
        <div className="dashboard-message" role="note">
          <AlertCircle size={20} />
          <strong>Manager token required</strong>
          <span>{tokenMessage}</span>
          <button type="button" className="button button-outline" onClick={onOpenSettings}>
            <Settings size={14} /> Open settings
          </button>
        </div>
      )}
      {status === 'ready' && config.servers.length === 0 && (
        <div className="dashboard-message">
          <Server size={22} />
          <strong>No DNS servers configured</strong>
          <span>Add an AdGuard Home instance to see its health and traffic statistics.</span>
          <button type="button" className="button button-primary" onClick={onOpenSettings}>
            <Settings size={14} /> Configure servers
          </button>
        </div>
      )}
    </>
  )
}

function ServerDashboardContent({
  config,
  dashboard,
  pendingValue,
}: Readonly<{ config: DataPageProps['config']; dashboard: DashboardData; pendingValue: ReactNode }>) {
  const statisticsScope = dashboard.statisticsComplete
    ? 'Across enabled servers'
    : `${dashboard.loadedServerCount} of ${dashboard.enabledCount} servers loaded`
  const rankingScope = dashboard.statisticsComplete ? '' : ` · ${statisticsScope}`

  return (
    <>
      {!dashboard.statisticsComplete && <p className="updated-at dashboard-load-progress">{dashboard.updateMessage}</p>}
      <DashboardStatistics
        dashboard={dashboard}
        pendingValue={pendingValue}
        statisticsScope={statisticsScope}
        configuredServerCount={config.servers.length}
      />
      {dashboard.fetchError && (
        <div className="query-log-error">
          <AlertCircle size={14} />
          {dashboard.fetchError}
        </div>
      )}
      <section className="traffic-panel" aria-labelledby="traffic-heading">
        <div className="traffic-panel-heading">
          <div>
            <div className="section-kicker">QUERY VOLUME</div>
            <h2 id="traffic-heading">DNS traffic</h2>
            <p>Rolling 24 hours · grouped by hour, with minute detail when zoomed in</p>
          </div>
          <span className="updated-at">{dashboard.updateMessage}</span>
        </div>
        {!dashboard.hasStatistics && dashboard.loading
          ? <section aria-busy="true" aria-label="Loading DNS traffic"><Skeleton className="skeleton-chart" /></section>
          : <TrafficChart
              series={dashboard.series}
              hourStarts={dashboard.hourStarts}
              minuteStarts={dashboard.minuteStarts}
              minuteSeries={dashboard.minuteSeries}
              serverIds={dashboard.serverIds}
              serverColor={serverColor}
            />}
      </section>
      <DashboardInsights dashboard={dashboard} rankingScope={rankingScope} />
      <DashboardOutcomeRankings
        key={dashboard.rankingScope ? 'available' : 'unavailable'}
        dashboard={dashboard}
        rankingScope={rankingScope}
        servers={config.servers}
      />
      <ServerOverview config={config} dashboard={dashboard} pendingValue={pendingValue} />
      <DashboardFooter lastUpdated={dashboard.lastUpdated} />
    </>
  )
}

function DashboardStatistics({
  dashboard,
  pendingValue,
  statisticsScope,
  configuredServerCount,
}: Readonly<{
  dashboard: DashboardData
  pendingValue: ReactNode
  statisticsScope: string
  configuredServerCount: number
}>) {
  const blockedDetail = getBlockedDetail(dashboard, statisticsScope)
  const latencyDetail = getLatencyDetail(dashboard, statisticsScope)
  const averageLatency = dashboard.averageLatency === null
    ? '—'
    : formatMilliseconds(dashboard.averageLatency)

  return (
    <section className="server-stat-grid" aria-label="DNS server summary">
      <StatCard
        label="ENABLED SERVERS"
        value={enabledServerValue(dashboard, pendingValue)}
        detail={`${configuredServerCount} configured`}
        icon={<Server size={15} />}
        tone={!dashboard.fetchError && dashboard.onlineCount === dashboard.enabledCount && dashboard.enabledCount > 0 ? 'good' : 'neutral'}
      />
      <StatCard
        label="REQUESTS · 24H"
        value={dashboard.hasStatistics ? dashboard.requestCount.toLocaleString() : pendingValue}
        detail={statisticsScope}
        icon={<Activity size={15} />}
      />
      <StatCard
        label="BLOCKED · 24H"
        value={dashboard.hasStatistics ? dashboard.blockedCount.toLocaleString() : pendingValue}
        detail={blockedDetail}
        icon={<ShieldAlert size={15} />}
        tone="blocked"
      />
      <StatCard
        label="AVG. RESPONSE · 24H"
        value={dashboard.hasStatistics ? averageLatency : pendingValue}
        detail={latencyDetail}
        icon={<Gauge size={15} />}
      />
    </section>
  )
}

function enabledServerValue(dashboard: DashboardData, pendingValue: ReactNode): ReactNode {
  if (!dashboard.hasCollectionStatus) return pendingValue
  const onlineCount = dashboard.fetchError ? '—' : dashboard.onlineCount
  return `${onlineCount} / ${dashboard.enabledCount}`
}

function getBlockedDetail(dashboard: DashboardData, statisticsScope: string): string {
  if (!dashboard.statisticsComplete) return statisticsScope
  if (dashboard.requestCount > 0) return `${((dashboard.blockedCount / dashboard.requestCount) * 100).toFixed(1)}% of requests`
  return 'No requests in this period'
}

function getLatencyDetail(dashboard: DashboardData, statisticsScope: string): string {
  if (!dashboard.statisticsComplete) return statisticsScope
  if (dashboard.latencyCount > 0) return `From ${dashboard.latencyCount.toLocaleString()} measured queries`
  return 'No latency data in this period'
}

function DashboardInsights({ dashboard, rankingScope }: Readonly<{ dashboard: DashboardData; rankingScope: string }>) {
  const loadingEmptyText = !dashboard.hasStatistics && dashboard.loading
  return (
    <section className="top-insights-grid" aria-label="Top DNS activity in the last 24 hours">
      <TopValuesCard
        title="Top domains"
        subtitle={`Most requested${rankingScope}`}
        items={dashboard.topDomains}
        emptyText={loadingEmptyText ? 'Loading domain statistics…' : 'No domain data in the loaded servers'}
      />
      <TopValuesCard
        title="Top client IPs"
        subtitle={`Most active clients${rankingScope}`}
        items={dashboard.topClientIps}
        emptyText={loadingEmptyText ? 'Loading client statistics…' : 'No client IP data in the loaded servers'}
      />
      <TopValuesCard
        title="Top upstreams"
        subtitle={`Resolvers used${rankingScope}`}
        items={dashboard.topUpstreams}
        emptyText={loadingEmptyText ? 'Loading upstream statistics…' : 'Upstream details are unavailable'}
      />
    </section>
  )
}

function DashboardOutcomeRankings({
  dashboard,
  rankingScope,
  servers,
}: Readonly<{ dashboard: DashboardData; rankingScope: string; servers: DataPageProps['config']['servers'] }>) {
  const [selected, setSelected] = useState<(DashboardRankingTarget & { count: number; scope: DashboardRankingScope }) | null>(null)
  const loading = !dashboard.hasStatistics && dashboard.loading
  const scope = dashboard.rankingScope
  const rankings = [
    { title: 'Top blocked domains', items: dashboard.topBlockedDomains, kind: 'domain', outcome: 'blocked' },
    { title: 'Top blocked client IPs', items: dashboard.topBlockedClientIps, kind: 'client', outcome: 'blocked' },
    { title: 'Top allowed domains', items: dashboard.topAllowedDomains, kind: 'domain', outcome: 'allowed' },
    { title: 'Top allowed client IPs', items: dashboard.topAllowedClientIps, kind: 'client', outcome: 'allowed' },
  ] as const
  return (
    <section className="top-insights-grid top-outcomes-grid" aria-label="Blocked and allowed DNS activity in the last 24 hours">
      {rankings.map(({ title, items, kind, outcome }) => (
        <TopValuesCard
          key={title}
          title={title}
          subtitle={`By request count${rankingScope}`}
          items={items}
          emptyText={loading ? 'Loading query statistics…' : title.replace('Top ', 'No ')}
          onSelect={scope ? (item) => setSelected({ ...item, kind, outcome, scope }) : undefined}
        />
      ))}
      {selected && <DashboardRankingDetails selection={selected} servers={servers} onClose={() => setSelected(null)} />}
    </section>
  )
}

function ServerOverview({
  config,
  dashboard,
  pendingValue,
}: Readonly<{ config: DataPageProps['config']; dashboard: DashboardData; pendingValue: ReactNode }>) {
  return (
    <section className="server-overview-section" aria-labelledby="server-overview-title">
      <div className="server-overview-heading">
        <div>
          <div className="section-kicker">SERVER HEALTH</div>
          <h2 id="server-overview-title">Instance overview</h2>
        </div>
        <span>
          {config.servers.length} {config.servers.length === 1 ? 'server' : 'servers'}
        </span>
      </div>
      <div className="server-overview-grid">
        {dashboard.serverRows.map((row) => (
          <ServerOverviewCard
            key={row.server.id}
            row={row}
            serverIds={dashboard.serverIds}
            fetchError={dashboard.fetchError}
            loading={dashboard.loading}
            pendingValue={pendingValue}
          />
        ))}
      </div>
    </section>
  )
}

function ServerOverviewCard({
  row,
  serverIds,
  fetchError,
  loading,
  pendingValue,
}: Readonly<{
  row: ServerRow
  serverIds: string[]
  fetchError: string
  loading: boolean
  pendingValue: ReactNode
}>) {
  const { server, source, collection, metrics } = row
  const serverStatus = resolveServerHealth(server.enabled, fetchError, collection?.status)
  const metricsReady = !server.enabled || Boolean(source)
  const statusLabel = formatServerHealth(serverStatus)
  const blockRate = getServerBlockRate(metricsReady, metrics.recentRequests, metrics.blockedRequests, pendingValue)
  const color = serverColor(server.id, serverIds)

  return (
    <article className="server-overview-card">
      <div className="server-overview-card-heading">
        <span className="server-card-icon" style={{ color }}>
          <Server size={15} />
        </span>
        <div className="server-card-title">
          <h3>{server.name || server.id}</h3>
          <span>{server.url}</span>
        </div>
        <span
          className={`health-pill health-${serverStatus}`}
          title={collection && collection.status !== 'checking' ? `Last collection check: ${new Date(collection.checkedAt).toLocaleString()}` : undefined}
        >
          <i />
          {statusLabel}
        </span>
      </div>
      {collection?.error && server.enabled && (
        <p className="server-health-error" title={collection.error}>
          {collection.error}
        </p>
      )}
      <div className="server-sparkline">
        {!metricsReady && loading
          ? <Skeleton style={{ height: '100%' }} />
          : <Sparkline values={metrics.hourlyRequests} color={color} />}
      </div>
      <div className="server-card-metrics" aria-busy={!metricsReady && loading}>
        <div>
          <small>REQUESTS · 24H</small>
          <strong>{metricsReady ? metrics.recentRequests.toLocaleString() : pendingValue}</strong>
        </div>
        <div>
          <small>BLOCK RATE · 24H</small>
          <strong>{blockRate}</strong>
        </div>
        <div>
          <small>TOP DOMAIN · 24H</small>
          <strong className="top-domain" title={metrics.topDomain}>
            {metricsReady ? metrics.topDomain || '—' : pendingValue}
          </strong>
        </div>
      </div>
    </article>
  )
}

function resolveServerHealth(enabled: boolean, fetchError: string, collectionStatus?: ServerHealth): ServerHealth {
  if (!enabled) return 'disabled'
  if (fetchError) return 'unknown'
  return collectionStatus ?? 'checking'
}

function formatServerHealth(status: ServerHealth): string {
  if (status === 'checking') return 'Checking'
  if (status === 'offline') return 'Collection unavailable'
  return status[0].toUpperCase() + status.slice(1)
}

function getServerBlockRate(
  metricsReady: boolean,
  recentRequests: number,
  blockedRequests: number,
  pendingValue: ReactNode,
): ReactNode {
  if (!metricsReady) return pendingValue
  if (recentRequests > 0) return `${((blockedRequests / recentRequests) * 100).toFixed(1)}%`
  return '—'
}

function DashboardFooter({ lastUpdated }: Readonly<{ lastUpdated: Date | null }>) {
  return (
    <div className="dashboard-footer">
      <span>
        Metrics cover the last 24 hours of locally retained query logs; offline servers show cached results when
        available.
      </span>
      <span>
        {lastUpdated ? `Last checked ${lastUpdated.toLocaleTimeString()}` : 'Connecting to enabled servers…'}
      </span>
    </div>
  )
}
