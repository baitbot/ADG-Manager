import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Skeleton } from './Skeleton'

const rows = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']
const columns = ['time', 'server', 'domain', 'client', 'type', 'result', 'latency', 'action']

export function LoadingStatus({ loading, label }: Readonly<{ loading: boolean; label: string }>) {
  const [message, setMessage] = useState('')
  // Establish the live region before updating its text, including on initial load.
  useEffect(() => {
    setMessage(loading ? label : '')
  }, [loading, label])
  return (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </span>
  )
}

function LoadingRegion({
  label,
  className = '',
  children,
}: Readonly<{
  label: string
  className?: string
  children: ReactNode
}>) {
  return (
    <section className={`loading-skeleton ${className}`} aria-busy="true" aria-label={label}>
      <div aria-hidden="true">{children}</div>
    </section>
  )
}

export function QueryLogSkeleton() {
  return (
    <LoadingRegion label="Loading DNS requests…" className="query-log-skeleton">
      <div className="skeleton-query-header">
        {columns.map((column) => (
          <Skeleton key={column} className={`skeleton-column skeleton-${column}`} />
        ))}
      </div>
      {rows.map((row) => (
        <div key={row} className="skeleton-query-row">
          {columns.map((column) => (
            <Skeleton key={column} className={`skeleton-column skeleton-${column}`} />
          ))}
        </div>
      ))}
    </LoadingRegion>
  )
}

export function DashboardSkeleton() {
  return (
    <LoadingRegion label="Loading DNS server statistics…" className="dashboard-skeleton">
      <div className="server-stat-grid">
        {['servers', 'requests', 'blocked', 'latency'].map((item) => (
          <div key={item} className="skeleton-card">
            <Skeleton className="skeleton-label" />
            <Skeleton className="skeleton-value" />
            <Skeleton className="skeleton-detail" />
          </div>
        ))}
      </div>
      <div className="skeleton-card skeleton-traffic">
        <Skeleton className="skeleton-title" />
        <Skeleton className="skeleton-detail" />
        <Skeleton className="skeleton-chart" />
      </div>
      <div className="top-insights-grid">
        {['domains', 'clients', 'upstreams'].map((item) => (
          <div key={item} className="skeleton-card">
            <Skeleton className="skeleton-title" />
            {rows.slice(0, 3).map((row) => (
              <Skeleton key={row} className="skeleton-insight" />
            ))}
          </div>
        ))}
      </div>
      <div className="server-overview-grid">
        {['first', 'second'].map((item) => (
          <div key={item} className="skeleton-card">
            <Skeleton className="skeleton-title" />
            <Skeleton className="skeleton-detail" />
            <Skeleton className="skeleton-sparkline" />
          </div>
        ))}
      </div>
    </LoadingRegion>
  )
}

export function SettingsSkeleton({ label = 'Loading server configuration…' }: Readonly<{ label?: string }>) {
  return (
    <LoadingRegion label={label} className="settings-skeleton">
      <div className="skeleton-card">
        <Skeleton className="skeleton-title" />
        <div className="server-fields">
          {['name', 'url', 'username', 'password'].map((field) => (
            <div key={field} className="skeleton-field">
              <Skeleton className="skeleton-label" />
              <Skeleton className="skeleton-input" />
            </div>
          ))}
        </div>
      </div>
    </LoadingRegion>
  )
}

export function SettingsFieldSkeleton({ label }: Readonly<{ label: string }>) {
  return (
    <LoadingRegion label={label} className="settings-field-skeleton">
      <Skeleton className="skeleton-label" />
      <Skeleton className="skeleton-input" />
    </LoadingRegion>
  )
}
