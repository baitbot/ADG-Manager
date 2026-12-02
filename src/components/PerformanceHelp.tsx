import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CircleHelp } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { AdGuardServerConfig } from '../models/config'
import type { PerformanceSample } from '../models/performance'
import { formatPerformanceDuration } from '../models/performance'

export function PerformanceHelp({ servers, samples, hasManagerSession }: Readonly<{
  servers: AdGuardServerConfig[]
  samples: PerformanceSample[]
  hasManagerSession: boolean
}>) {
  const [open, setOpen] = useState(false)
  const [tooltipPosition, setTooltipPosition] = useState({ left: 16, top: 16 })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const enabledServers = servers.filter((server) => server.enabled)

  useLayoutEffect(() => {
    if (!open) return
    const positionTooltip = () => {
      const trigger = triggerRef.current
      const tooltip = tooltipRef.current
      if (!trigger || !tooltip) return
      const triggerBounds = trigger.getBoundingClientRect()
      const tooltipBounds = tooltip.getBoundingClientRect()
      const margin = 16
      const left = Math.max(
        margin,
        Math.min(triggerBounds.right + 8, window.innerWidth - tooltipBounds.width - margin),
      )
      const top = Math.max(
        margin,
        Math.min(triggerBounds.top - tooltipBounds.height - 8, window.innerHeight - tooltipBounds.height - margin),
      )
      setTooltipPosition((current) => (current.left === left && current.top === top ? current : { left, top }))
    }
    positionTooltip()
    window.addEventListener('resize', positionTooltip)
    window.addEventListener('scroll', positionTooltip, true)
    return () => {
      window.removeEventListener('resize', positionTooltip)
      window.removeEventListener('scroll', positionTooltip, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('keydown', dismissOnEscape, true)
    return () => document.removeEventListener('keydown', dismissOnEscape, true)
  }, [open])

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: This hover boundary keeps the tooltip open; its button owns keyboard interaction.
    <div
      className="help"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={(event) => {
        if (event.relatedTarget && tooltipRef.current?.contains(event.relatedTarget as Node)) return
        if (!event.currentTarget.contains(document.activeElement)) setOpen(false)
      }}
    >
      <button
        type="button"
        className="icon-button performance-help-trigger"
        ref={triggerRef}
        aria-label="Performance metrics"
        aria-describedby={open ? 'performance-metrics' : undefined}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
      >
        <CircleHelp size={16} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div
          id="performance-metrics"
          ref={tooltipRef}
          role="tooltip"
          className="performance-tooltip"
          style={tooltipPosition}
          onMouseLeave={(event) => {
            if (event.relatedTarget && triggerRef.current?.contains(event.relatedTarget as Node)) return
            if (!triggerRef.current?.contains(document.activeElement)) setOpen(false)
          }}
        >
          <strong>Query-log performance</strong>
          {!hasManagerSession && <p>Connect the manager to see timings.</p>}
          {hasManagerSession && !enabledServers.length && <p>No enabled DNS servers.</p>}
          {hasManagerSession && enabledServers.map((server) => {
            const sample = samples.find((item) => item.id === server.id)
            return (
              <section key={server.id} className="performance-server">
                <strong>{server.name || server.id}</strong>
                {!sample && <p>Waiting for first request…</p>}
                {sample && (
                  <>
                    <dl>
                      <div><dt>API → frontend</dt><dd>{formatPerformanceDuration(sample.frontendRequestMs)}</dd></div>
                      <div><dt>Database write</dt><dd>{formatPerformanceDuration(sample.timings?.databaseWriteMs)}</dd></div>
                      <div><dt>DNS server → API</dt><dd>{formatPerformanceDuration(sample.timings?.dnsFetchMs)}</dd></div>
                    </dl>
                    <p>{sample.status === 'offline' ? 'Collection unavailable' : `Collected ${new Date(sample.checkedAt).toLocaleTimeString()}`}</p>
                  </>
                )}
              </section>
            )
          })}
          <p>Frontend: request, download and JSON parsing. Backend: latest 100-record poll; write includes transaction and retention cleanup, not cache reads or backfill.</p>
        </div>,
        triggerRef.current?.closest('dialog') ?? document.body,
      )}
    </div>
  )
}
