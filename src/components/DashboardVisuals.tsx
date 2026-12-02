import type { ReactNode } from 'react'
import { Area, AreaChart, ResponsiveContainer, XAxis, YAxis } from 'recharts'
import type { RankedQueryValue } from '../queryLogs'
import { useChartAnimation } from '../controllers/useChartAnimation'

export { TrafficChart } from './TrafficChart'
export {
  formatTrafficChartHour,
  formatTrafficChartMinute,
  resizeTrafficChartWindow,
  resolveTrafficChartWindow,
  selectTrafficChartWindow,
  shiftTrafficChartWindow,
} from '../models/trafficChart'
export type { TrafficChartWindow } from '../models/trafficChart'

export function StatCard({
  label,
  value,
  detail,
  icon,
  tone = 'neutral',
}: Readonly<{ label: string; value: ReactNode; detail: string; icon: ReactNode; tone?: 'neutral' | 'good' | 'blocked' }>) {
  return (
    <article className={`server-stat-card stat-${tone}`}>
      <span className="server-stat-icon">{icon}</span>
      <div>
        <small>{label}</small>
        <strong>{value}</strong>
        <span>{detail}</span>
      </div>
    </article>
  )
}

export function TopValuesCard({
  title,
  subtitle,
  items,
  emptyText,
  onSelect,
}: Readonly<{
  title: string
  subtitle: string
  items: RankedQueryValue[]
  emptyText: string
  onSelect?: (item: RankedQueryValue) => void
}>) {
  const maxCount = items[0]?.count ?? 1
  return (
    <article className="top-insight-card">
      <header>
        <div>
          <h2>{title}</h2>
          <p>{subtitle} · last 24 hours</p>
        </div>
        <span>TOP 5</span>
      </header>
      {items.length ? (
        <ol>
          {items.map(({ value, count }, index) => (
            <li key={value}>
              <span className="top-insight-rank">{String(index + 1).padStart(2, '0')}</span>
              <div className="top-insight-value">
                {onSelect ? (
                  <button
                    type="button"
                    className="top-insight-detail-trigger"
                    title={value}
                    aria-haspopup="dialog"
                    onClick={() => onSelect({ value, count })}
                  >
                    {value}
                  </button>
                ) : <strong title={value}>{value}</strong>}
                <span>
                  <i style={{ width: `${Math.max(5, (count / maxCount) * 100)}%` }} />
                </span>
              </div>
              <b>{count.toLocaleString()}</b>
            </li>
          ))}
        </ol>
      ) : (
        <div className="top-insight-empty">{emptyText}</div>
      )}
    </article>
  )
}

export function Sparkline({ values, color }: Readonly<{ values: number[]; color: string }>) {
  const animateCharts = useChartAnimation()
  const data = values.map((requests, index) => ({ index, requests }))
  return (
    <ResponsiveContainer
      className="server-sparkline-chart"
      width="100%"
      height="100%"
      initialDimension={{ width: 260, height: 50 }}
      role="img"
      aria-label="Hourly DNS request trend"
    >
      <AreaChart data={data} margin={{ top: 4, right: 1, bottom: 0, left: 1 }} accessibilityLayer={false}>
        <XAxis dataKey="index" hide />
        <YAxis domain={[0, 'auto']} hide />
        <Area
          type="linear"
          dataKey="requests"
          stroke={color}
          strokeWidth={2}
          fill={color}
          fillOpacity={0.1}
          dot={false}
          activeDot={false}
          isAnimationActive={animateCharts}
          animationDuration={220}
          animationEasing="ease-out"
        />
      </AreaChart>
    </ResponsiveContainer>
  )
}
