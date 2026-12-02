import { useMemo } from 'react'
import type { ResolvedTrafficChartWindow, TrafficChartGranularity } from '../models/trafficChart'

export function TrafficChartToolbar({
  granularity,
  visibleWindow,
  visibleTimes,
  bucketCount,
  hasMinuteBuckets,
  timeLabels,
  pickerId,
  activeTime,
  onActivate,
  onZoom,
  onShift,
  onReset,
}: Readonly<{
  granularity: TrafficChartGranularity
  visibleWindow: ResolvedTrafficChartWindow
  visibleTimes: readonly Date[]
  bucketCount: number
  hasMinuteBuckets: boolean
  timeLabels: readonly string[]
  pickerId: string
  activeTime: Date | null
  onActivate: (timeAt: number | null) => void
  onZoom: (direction: 'in' | 'out') => void
  onShift: (direction: -1 | 1) => void
  onReset: () => void
}>) {
  const unit = `${granularity}s`
  const rangeUnit = visibleTimes.length === 1 ? granularity : unit
  const isFullRange = visibleWindow.size >= bucketCount
  const timeOptions = useMemo(() => visibleTimes.map((time, index) => (
    <option key={time.getTime()} value={time.getTime()}>
      {timeLabels[index]}
    </option>
  )), [visibleTimes, timeLabels])
  return (
    <div className="traffic-chart-toolbar">
      <span className="traffic-chart-range" aria-live="polite">
        {visibleTimes.length
          ? `Showing ${timeLabels[0]} – ${timeLabels.at(-1)} · ${visibleTimes.length} ${rangeUnit}`
          : 'No traffic data available'}
      </span>
      <span className="traffic-chart-drag-hint">Drag across the chart to zoom into a time range</span>
      <fieldset className="traffic-chart-controls">
        <legend className="sr-only">Traffic chart controls</legend>
        <button
          type="button"
          className="button button-quiet"
          aria-label="Zoom in"
          disabled={visibleWindow.size <= 1 && (granularity === 'minute' || !hasMinuteBuckets)}
          onClick={() => onZoom('in')}
        >
          Zoom in
        </button>
        <button
          type="button"
          className="button button-quiet"
          aria-label="Zoom out"
          disabled={isFullRange}
          onClick={() => onZoom('out')}
        >
          Zoom out
        </button>
        <button
          type="button"
          className="button button-quiet"
          aria-label={`Show earlier ${unit}`}
          disabled={visibleWindow.startIndex <= 0 || isFullRange}
          onClick={() => onShift(-1)}
        >
          Earlier
        </button>
        <button
          type="button"
          className="button button-quiet"
          aria-label={`Show later ${unit}`}
          disabled={visibleWindow.startIndex >= visibleWindow.maxStartIndex || isFullRange}
          onClick={() => onShift(1)}
        >
          Later
        </button>
        <button
          type="button"
          className="button button-quiet"
          aria-label="Reset zoom"
          disabled={granularity === 'hour' && isFullRange}
          onClick={onReset}
        >
          Reset zoom
        </button>
        <label className="traffic-chart-time-picker" htmlFor={pickerId}>
          Time details{' '}
          <select
            id={pickerId}
            aria-label="Choose a time for exact traffic counts"
            value={activeTime?.getTime() ?? ''}
            disabled={!visibleTimes.length}
            onChange={(event) => onActivate(event.currentTarget.value ? Number(event.currentTarget.value) : null)}
          >
            <option value="">Choose a time</option>
            {timeOptions}
          </select>
        </label>
      </fieldset>
    </div>
  )
}
