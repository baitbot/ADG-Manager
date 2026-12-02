import { dashboardSummaries, summarizeDashboard } from '../server/dashboard-summary.ts'
import { emptyDashboardTotals } from '../src/models/dashboard.ts'

export function dashboardSnapshot(sources, end = Date.now() + 1) {
  const range = { start: end - 24 * 60 * 60 * 1_000, end }
  const summary = summarizeDashboard(sources.map((source) => ({ ...source, entries: source.entries ?? [] })), range)
  return {
    range,
    totals: summary.totals,
    servers: summary.servers.map(({ id, metrics }) => {
      const source = sources.find((item) => item.id === id)
      return {
        id,
        name: source.name ?? id,
        status: source.status ?? 'checking',
        checkedAt: source.checkedAt ?? new Date(0).toISOString(),
        ...(source.error ? { error: source.error } : {}),
        ...(source.timings ? { timings: source.timings } : {}),
        metrics,
      }
    }),
  }
}

export function dashboardEvents(sources, end = Date.now() + 1) {
  const snapshot = dashboardSnapshot(sources, end)
  const statuses = snapshot.servers.map(({ metrics, ...status }) => status)
  const events = [{ type: 'status', range: snapshot.range, servers: statuses }]
  for (const { server, totals } of dashboardSummaries(sources.map((source) => ({ ...source, entries: source.entries ?? [] })), snapshot.range)) {
    events.push({ type: 'server', server: { ...statuses.find((source) => source.id === server.id), metrics: server.metrics }, totals })
  }
  events.push({ type: 'complete' })
  return events
}

export function dashboardResponse(sources, end) {
  return new Response(`${dashboardEvents(sources, end).map((event) => JSON.stringify(event)).join('\n')}\n`, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
  })
}

export async function readDashboardResponse(response) {
  const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line))
  if (events[0]?.type !== 'status' || events.at(-1)?.type !== 'complete') throw new Error('Incomplete dashboard stream')
  const updates = events.filter((event) => event.type === 'server')
  return { range: events[0].range, servers: updates.map((event) => event.server), totals: updates.at(-1)?.totals ?? emptyDashboardTotals() }
}
