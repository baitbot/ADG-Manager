import { memo, useCallback, useId, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { DotItemDotProps, MouseHandlerDataParam } from 'recharts'
import {
  calculateTrafficZoom,
  minuteWindowForHour,
  resolveTrafficChartWindow,
  selectTrafficChartWindow,
  shiftTrafficChartWindow,
  trafficBucketFormatter,
} from '../models/trafficChart'
import type { ResolvedTrafficChartWindow, TrafficChartGranularity, TrafficChartWindow, TrafficSeries } from '../models/trafficChart'
import { useChartAnimation } from '../controllers/useChartAnimation'
import { TrafficChartToolbar } from './TrafficChartToolbar'

type TrafficPoint = { timestamp: number; timeLabel: string; values: number[] }
type TrafficChartDrag = { startIndex: number; currentIndex: number; startX: number }
type HoveredChartIndex = { rangeKey: string; index: number | null }

const trafficChartMargin = { top: 22, right: 16, bottom: 4, left: 0 }
const trafficChartYAxisWidth = 52

export const TrafficChart = memo(function TrafficChart({
  series,
  hourStarts,
  minuteStarts,
  minuteSeries,
  serverIds,
  serverColor,
}: Readonly<{
  series: TrafficSeries[]
  hourStarts: Date[]
  minuteStarts: Date[]
  minuteSeries: TrafficSeries[]
  serverIds: string[]
  serverColor: (serverId: string, serverIds: string[]) => string
}>) {
  const [chartGranularity, setChartGranularity] = useState<TrafficChartGranularity>('hour')
  const [chartWindow, setChartWindow] = useState<TrafficChartWindow>(() => ({
    size: hourStarts.length,
    startAt: hourStarts[0]?.getTime() ?? null,
  }))
  const [activeTimeAt, setActiveTimeAt] = useState<number | null>(null)
  const detailId = `traffic-time-details-${useId()}`
  const bucketStarts = chartGranularity === 'hour' ? hourStarts : minuteStarts
  const bucketSeries = chartGranularity === 'hour' ? series : minuteSeries
  const visibleWindow = useMemo(() => resolveTrafficChartWindow(bucketStarts, chartWindow), [bucketStarts, chartWindow])
  const { startIndex, endIndex } = visibleWindow
  const visibleTimes = useMemo(() => bucketStarts.slice(startIndex, endIndex), [bucketStarts, startIndex, endIndex])
  const timeLabels = useMemo(() => {
    const formatter = trafficBucketFormatter(chartGranularity)
    return visibleTimes.map((time) => formatter.format(time))
  }, [chartGranularity, visibleTimes])
  const chartData = useMemo((): TrafficPoint[] => visibleTimes.map((time, index) => ({
    timestamp: time.getTime(),
    timeLabel: timeLabels[index],
    values: bucketSeries.map((item) => item.values[startIndex + index] ?? 0),
  })), [visibleTimes, timeLabels, bucketSeries, startIndex])
  const maxValue = useMemo(() => Math.max(0, ...chartData.flatMap((point) => point.values)), [chartData])
  const hasData = maxValue > 0
  const { index: activeIndex, counts: activeCounts } = resolveActiveTrafficDetails(
    activeTimeAt,
    bucketStarts,
    visibleWindow,
    bucketSeries,
    serverIds,
    serverColor,
  )
  const selectRange = useCallback((firstIndex: number, lastIndex: number) => {
    const nextWindow = selectTrafficChartWindow(bucketStarts, chartWindow, firstIndex, lastIndex)
    if (!nextWindow) return
    setActiveTimeAt(null)
    if (chartGranularity === 'hour' && nextWindow.size === 1) {
      const minuteWindow = minuteWindowForHour(
        minuteStarts,
        bucketStarts.find((hour) => hour.getTime() === nextWindow.startAt),
      )
      if (minuteWindow) {
        setChartGranularity('minute')
        setChartWindow(minuteWindow)
        return
      }
    }
    setChartWindow(nextWindow)
  }, [bucketStarts, chartWindow, chartGranularity, minuteStarts])

  const zoom = (direction: 'in' | 'out') => {
    const next = calculateTrafficZoom({
      granularity: chartGranularity,
      direction,
      chartWindow,
      hourStarts,
      minuteStarts,
    })
    if (next.granularity !== chartGranularity) setChartGranularity(next.granularity)
    setChartWindow(next.window)
  }
  const shift = (direction: -1 | 1) => {
    setChartWindow((current) => shiftTrafficChartWindow(bucketStarts, current, direction))
  }
  const reset = () => {
    setChartGranularity('hour')
    setChartWindow({ size: hourStarts.length, startAt: hourStarts[0]?.getTime() ?? null })
    setActiveTimeAt(null)
  }

  return (
    <div className="traffic-chart-wrap">
      <TrafficChartToolbar
        granularity={chartGranularity}
        visibleWindow={visibleWindow}
        visibleTimes={visibleTimes}
        bucketCount={bucketStarts.length}
        hasMinuteBuckets={minuteStarts.length > 0}
        timeLabels={timeLabels}
        pickerId={`${detailId}-picker`}
        activeTime={visibleTimes[activeIndex] ?? null}
        onActivate={setActiveTimeAt}
        onZoom={zoom}
        onShift={shift}
        onReset={reset}
      />
      <TrafficChartPlot
        chartData={chartData}
        visibleTimes={visibleTimes}
        granularity={chartGranularity}
        series={bucketSeries}
        startIndex={startIndex}
        maxValue={maxValue}
        serverIds={serverIds}
        serverColor={serverColor}
        onActivate={setActiveTimeAt}
        onSelect={selectRange}
      />
      <TrafficKeyboardPoints
        chartData={chartData}
        series={bucketSeries}
        detailId={detailId}
        onActivate={setActiveTimeAt}
      />
      {!hasData && <div className="chart-empty-state">No recorded DNS requests in the visible time range.</div>}
      <TrafficPointDetails
        id={detailId}
        timeLabel={timeLabels[activeIndex] ?? null}
        counts={activeCounts}
        onDismiss={() => setActiveTimeAt(null)}
      />
      <div className="chart-legend">
        {series.map((item) => (
          <span key={item.id}>
            <i style={{ backgroundColor: serverColor(item.id, serverIds) }} />
            {item.name}
          </span>
        ))}
      </div>
    </div>
  )
})

const TrafficChartPlot = memo(function TrafficChartPlot({
  chartData,
  visibleTimes,
  granularity,
  series,
  startIndex,
  maxValue,
  serverIds,
  serverColor,
  onActivate,
  onSelect,
}: Readonly<{
  chartData: TrafficPoint[]
  visibleTimes: Date[]
  granularity: TrafficChartGranularity
  series: TrafficSeries[]
  startIndex: number
  maxValue: number
  serverIds: string[]
  serverColor: (serverId: string, serverIds: string[]) => string
  onActivate: (timeAt: number) => void
  onSelect: (startIndex: number, endIndex: number) => void
}>) {
  const hasData = maxValue > 0
  const rangeKey = `${granularity}:${chartData[0]?.timestamp ?? 'empty'}:${chartData.length}`
  const animateCharts = useChartAnimation()
  const { dragSelection, chartMouseHandlers } = useTrafficChartDrag({ visibleTimes, rangeKey, onActivate, onSelect })
  const brushRange = trafficBrushRange(visibleTimes, dragSelection)
  const axis = useMemo(() => {
    const ticks = chartLabelIndexes(visibleTimes.length).map((index) => visibleTimes[index].getTime())
    const formatAxis = granularity === 'hour' ? formatTrafficChartAxisHour : formatTrafficChartAxisMinute
    const labels = new Map(ticks.map((timestamp) => [timestamp, formatAxis(new Date(timestamp), visibleTimes)]))
    return { ticks, format: (timestamp: number) => labels.get(Number(timestamp)) ?? '' }
  }, [granularity, visibleTimes])

  const areas = useMemo(() => series.map((item, seriesIndex) => {
    const color = serverColor(item.id, serverIds)
    return (
      <Area
        key={item.id}
        type="linear"
        name={item.name}
        dataKey={(point: TrafficPoint) => point.values[seriesIndex] ?? 0}
        stroke={color}
        strokeWidth={2.5}
        fill={color}
        fillOpacity={0.12}
        dot={
          <TrafficChartDot
            granularity={granularity}
            serverId={item.id}
            color={color}
            seriesName={item.name}
            seriesIndex={seriesIndex}
            startIndex={startIndex}
            onActivate={onActivate}
          />
        }
        activeDot={false}
        isAnimationActive={animateCharts}
        animationDuration={240}
        animationEasing="ease-out"
      />
    )
  }), [series, serverColor, serverIds, granularity, startIndex, onActivate, animateCharts])

  return (
    <section
      className="traffic-chart-scroll"
      aria-label={`${granularity === 'hour' ? 'Hourly' : 'Minute-by-minute'} traffic chart`}
      onPointerDownCapture={(event) => {
        if (event.pointerType !== 'mouse' || event.button !== 0) return
        const svg = event.currentTarget.querySelector('svg')
        if (svg && typeof svg.setPointerCapture === 'function') svg.setPointerCapture(event.pointerId)
      }}
    >
      <ResponsiveContainer
        className="traffic-chart"
        width="100%"
        height={264}
        initialDimension={{ width: 900, height: 264 }}
      >
        <AreaChart
          data={chartData}
          margin={trafficChartMargin}
          accessibilityLayer
          {...chartMouseHandlers}
        >
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 4" vertical={false} />
          <XAxis
            dataKey="timestamp"
            type="category"
            ticks={axis.ticks}
            interval={0}
            tickFormatter={axis.format}
            tick={{ fill: 'var(--muted-foreground)', fontSize: 9, fontFamily: 'var(--font-mono)' }}
            tickLine={false}
            axisLine={{ stroke: 'var(--border)' }}
            tickMargin={8}
            height={34}
          />
          <YAxis
            type="number"
            domain={[0, hasData ? 'auto' : 1]}
            ticks={hasData ? undefined : [0, 1]}
            tickCount={5}
            tickFormatter={(value) => Number(value).toLocaleString()}
            tick={{ fill: 'var(--muted-foreground)', fontSize: 9, fontFamily: 'var(--font-mono)' }}
            tickLine={false}
            axisLine={false}
            width={trafficChartYAxisWidth}
          />
          <Tooltip content={() => null} cursor={false} wrapperStyle={{ display: 'none' }} />
          {areas}
          {dragSelection && (
            <ReferenceArea
              x1={brushRange.startAt}
              x2={brushRange.endAt}
              y1={0}
              y2={Math.max(1, maxValue)}
              className="chart-zoom-selection"
              fill="var(--ring)"
              fillOpacity={0.14}
              stroke="none"
            />
          )}
        </AreaChart>
      </ResponsiveContainer>
    </section>
  )
})

const TrafficKeyboardPoints = memo(function TrafficKeyboardPoints({
  chartData,
  series,
  detailId,
  onActivate,
}: Readonly<{
  chartData: readonly TrafficPoint[]
  series: readonly TrafficSeries[]
  detailId: string
  onActivate: (timeAt: number) => void
}>) {
  return (
    <fieldset className="traffic-chart-keyboard-points sr-only">
      <legend className="sr-only">Traffic chart points</legend>
      {chartData.map(({ timestamp, timeLabel, values }) => {
        const countSummary = series
          .map((item, seriesIndex) => `${item.name}: ${values[seriesIndex].toLocaleString()} requests`)
          .join('; ')
        return (
          <button
            key={timestamp}
            type="button"
            aria-label={`${timeLabel}; ${countSummary}`}
            aria-describedby={detailId}
            onFocus={() => onActivate(timestamp)}
            onClick={() => onActivate(timestamp)}
          >
            {timeLabel}
          </button>
        )
      })}
    </fieldset>
  )
})

function trafficBrushRange(
  visibleTimes: readonly Date[],
  dragSelection: TrafficChartDrag | null,
): { startAt?: number; endAt?: number } {
  if (!dragSelection) return {}
  const startIndex = Math.min(dragSelection.startIndex, dragSelection.currentIndex)
  const endIndex = Math.max(dragSelection.startIndex, dragSelection.currentIndex)
  const singleBucket = startIndex === endIndex
  const visibleStartIndex = singleBucket && startIndex === visibleTimes.length - 1 ? startIndex - 1 : startIndex
  const visibleEndIndex = singleBucket ? Math.min(visibleTimes.length - 1, endIndex + 1) : endIndex
  return {
    startAt: visibleTimes[visibleStartIndex]?.getTime(),
    endAt: visibleTimes[visibleEndIndex]?.getTime(),
  }
}

type ActiveTrafficCount = { id: string; name: string; color: string; count: number }

function TrafficPointDetails({
  id,
  timeLabel,
  counts,
  onDismiss,
}: Readonly<{
  id: string
  timeLabel: string | null
  counts: ActiveTrafficCount[]
  onDismiss: () => void
}>) {
  const summary = timeLabel === null ? '' : counts
    .map(({ name, count }) => `${name}: ${count.toLocaleString()} requests`)
    .join('; ')
  return (
    <>
      <div className="chart-point-detail" id={id} hidden={timeLabel === null}>
        {timeLabel !== null && (
          <>
            <strong>{timeLabel}</strong>
            <div className="chart-point-values">
              {counts.map(({ id, name, color, count }) => (
                <span key={id}>
                  <i style={{ backgroundColor: color }} />
                  {name}: <b>{count.toLocaleString()}</b>
                </span>
              ))}
            </div>
            <button
              type="button"
              className="chart-point-detail-dismiss"
              onClick={onDismiss}
            >
              Hide details
            </button>
          </>
        )}
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {timeLabel === null ? '' : `${timeLabel}. ${summary}`}
      </span>
    </>
  )
}

function resolveActiveTrafficDetails(
  activeTimeAt: number | null,
  bucketStarts: readonly Date[],
  visibleWindow: ResolvedTrafficChartWindow,
  series: readonly TrafficSeries[],
  serverIds: string[],
  serverColor: (serverId: string, serverIds: string[]) => string,
): { index: number; counts: ActiveTrafficCount[] } {
  if (activeTimeAt === null) return { index: -1, counts: [] }
  const index = bucketStarts.findIndex((time) => time.getTime() === activeTimeAt)
  if (index < visibleWindow.startIndex || index >= visibleWindow.endIndex) return { index: -1, counts: [] }
  const counts = series.map((item) => ({
    id: item.id,
    name: item.name,
    color: serverColor(item.id, serverIds),
    count: item.values[index] ?? 0,
  }))
  return { index: index - visibleWindow.startIndex, counts }
}

function useTrafficChartDrag({
  visibleTimes,
  rangeKey,
  onActivate,
  onSelect,
}: {
  visibleTimes: readonly Date[]
  rangeKey: string
  onActivate: (timeAt: number) => void
  onSelect: (startIndex: number, endIndex: number) => void
}) {
  const [dragSelection, setDragSelection] = useState<TrafficChartDrag | null>(null)
  const hoveredChartIndex = useRef<HoveredChartIndex>({ rangeKey: '', index: null })
  const dataLength = visibleTimes.length
  const hoveredIndex = () => hoveredChartIndex.current.rangeKey === rangeKey
    ? hoveredChartIndex.current.index
    : null

  function onMouseDown(state: MouseHandlerDataParam, event: MouseEvent<SVGGraphicsElement>) {
    if (event.button !== 0 || dataLength < 2) return
    const index = hoveredIndex() ?? chartDataIndex(state, dataLength)
    if (index === null) return
    setDragSelection({ startIndex: index, currentIndex: index, startX: event.clientX })
  }

  function onMouseMove(state: MouseHandlerDataParam, event: MouseEvent<SVGGraphicsElement>) {
    const index = chartDataIndex(state, dataLength)
    hoveredChartIndex.current = { rangeKey, index }
    if (!dragSelection) {
      if (index !== null) onActivate(visibleTimes[index].getTime())
      return
    }
    event.preventDefault()
    const currentIndex = chartDragIndex(event, dataLength) ?? index ?? dragSelection.currentIndex
    setDragSelection((current) => current && current.currentIndex !== currentIndex ? { ...current, currentIndex } : current)
  }

  function onMouseUp(state: MouseHandlerDataParam, event: MouseEvent<SVGGraphicsElement>) {
    if (!dragSelection) return
    const endIndex = chartDragIndex(event, dataLength) ?? hoveredIndex() ??
      chartDataIndex(state, dataLength) ?? dragSelection.currentIndex
    setDragSelection(null)
    if (Math.abs(event.clientX - dragSelection.startX) < 8) return
    onSelect(dragSelection.startIndex, endIndex)
  }

  function onMouseLeave() {
    if (!dragSelection) hoveredChartIndex.current = { rangeKey, index: null }
  }

  function onClick(state: MouseHandlerDataParam) {
    const index = chartDataIndex(state, dataLength)
    if (index !== null) onActivate(visibleTimes[index].getTime())
  }

  return { dragSelection, chartMouseHandlers: { onMouseDown, onMouseMove, onMouseUp, onMouseLeave, onClick } }
}

type TrafficChartDotProps = Partial<DotItemDotProps> & Readonly<{
  granularity: TrafficChartGranularity
  serverId: string
  color: string
  seriesName: string
  seriesIndex: number
  startIndex: number
  onActivate: (timeAt: number) => void
}>

function TrafficChartDot({
  payload,
  cx,
  cy,
  index,
  granularity,
  serverId,
  color,
  seriesName,
  seriesIndex,
  startIndex,
  onActivate,
}: TrafficChartDotProps) {
  if (typeof cx !== 'number' || typeof cy !== 'number' || typeof index !== 'number' || !payload) return null
  const point = payload as TrafficPoint
  const timestamp = point.timestamp
  const pointIndex = startIndex + index
  const requestCount = (point.values[seriesIndex] ?? 0).toLocaleString()
  const title = `${seriesName} · ${point.timeLabel}: ${requestCount} requests`
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Keyboard-selectable time buttons provide an accessible equivalent.
    <circle
      className="chart-point"
      data-hour-index={granularity === 'hour' ? pointIndex : undefined}
      data-minute-index={granularity === 'minute' ? pointIndex : undefined}
      data-server-id={serverId}
      cx={cx}
      cy={cy}
      r={2.5}
      fill="var(--card)"
      stroke={color}
      strokeWidth={1.5}
      onMouseEnter={() => onActivate(timestamp)}
      onClick={() => onActivate(timestamp)}
    >
      <title>{title}</title>
    </circle>
  )
}

function chartDataIndex(state: MouseHandlerDataParam, dataLength: number): number | null {
  const activeIndex = state.activeTooltipIndex
  if (activeIndex === null || activeIndex === undefined) return null
  const index = typeof activeIndex === 'number' ? activeIndex : Number(activeIndex)
  return Number.isInteger(index) && index >= 0 && index < dataLength ? index : null
}

function chartDragIndex(event: MouseEvent<SVGGraphicsElement>, dataLength: number): number | null {
  const svg = event.currentTarget.querySelector('svg')
  const bounds = svg?.getBoundingClientRect()
  const chartWidth = svg?.viewBox.baseVal.width ?? 0
  const plotLeft = trafficChartMargin.left + trafficChartYAxisWidth
  const plotWidth = chartWidth - trafficChartMargin.right - plotLeft
  if (!bounds || bounds.width <= 0 || plotWidth <= 0 || !dataLength) return null
  const chartX = ((event.clientX - bounds.left) / bounds.width) * chartWidth
  return Math.max(0, Math.min(dataLength - 1, Math.round(((chartX - plotLeft) / plotWidth) * (dataLength - 1))))
}

function chartLabelIndexes(pointCount: number): number[] {
  if (pointCount <= 7) return Array.from({ length: pointCount }, (_, index) => index)
  const step = Math.ceil((pointCount - 1) / 6)
  const indexes = [0]
  for (let index = step; index < pointCount - 1; index += step) indexes.push(index)
  indexes.push(pointCount - 1)
  return indexes
}

function formatTrafficChartAxisHour(date: Date, visibleHours: Date[]): string {
  const sameLocalHour = (left: Date, right: Date) =>
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate() &&
    left.getHours() === right.getHours()
  const repeatedHour = visibleHours.some((hour) => hour !== date && sameLocalHour(hour, date))
  const firstHour = visibleHours[0]
  const datePrefix = firstHour && !sameLocalDate(firstHour, date)
    ? `${new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' }).format(date)} `
    : ''
  const time = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    ...(repeatedHour ? { timeZoneName: 'short' as const } : {}),
  }).format(date)
  return `${datePrefix}${time}`
}

function formatTrafficChartAxisMinute(date: Date, visibleMinutes: Date[]): string {
  const sameLocalMinute = (left: Date, right: Date) =>
    sameLocalDate(left, right) && left.getHours() === right.getHours() && left.getMinutes() === right.getMinutes()
  const repeatedMinute = visibleMinutes.some((minute) => minute !== date && sameLocalMinute(minute, date))
  const firstMinute = visibleMinutes[0]
  const datePrefix = firstMinute && !sameLocalDate(firstMinute, date)
    ? `${new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' }).format(date)} `
    : ''
  const time = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    ...(repeatedMinute ? { timeZoneName: 'short' as const } : {}),
  }).format(date)
  return `${datePrefix}${time}`
}

function sameLocalDate(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate()
}
