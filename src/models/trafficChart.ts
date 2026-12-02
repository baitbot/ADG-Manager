import type { QueryLogRecord } from './queryLogs'
import { queryTimestamp } from './queryLogs'

const minuteMilliseconds = 60 * 1_000
const hourMilliseconds = 60 * minuteMilliseconds

export type TrafficSeries = { id: string; name: string; values: number[] }
export type TrafficChartGranularity = 'hour' | 'minute'
export type TrafficChartWindow = { size: number; startAt: number | null }
export type ResolvedTrafficChartWindow = { startIndex: number; endIndex: number; size: number; maxStartIndex: number }

export function buildMinuteTrafficSeries(
  hourStarts: readonly Date[],
  servers: readonly Readonly<{
    id: string
    name: string
    enabled: boolean
    entries: readonly QueryLogRecord[]
  }>[],
): { minuteStarts: Date[]; series: TrafficSeries[] } {
  const firstHour = hourStarts[0]
  const lastHour = hourStarts.at(-1)
  const minuteCount = firstHour && lastHour
    ? Math.max(0, Math.ceil((lastHour.getTime() - firstHour.getTime() + hourMilliseconds) / minuteMilliseconds))
    : 0
  const minuteStarts = firstHour
    ? Array.from(
        { length: minuteCount },
        (_, index) => new Date(firstHour.getTime() + index * minuteMilliseconds),
      )
    : []
  const startAt = minuteStarts[0]?.getTime() ?? 0

  const series = servers
    .filter((server) => server.enabled)
    .map((server) => {
      const values = new Array(minuteStarts.length).fill(0)
      for (const entry of server.entries) {
        const timestamp = queryTimestamp(entry).getTime()
        const index = Math.floor((timestamp - startAt) / minuteMilliseconds)
        if (index >= 0 && index < values.length) values[index] += 1
      }
      return { id: server.id, name: server.name, values }
    })

  return { minuteStarts, series }
}

export function resolveTrafficChartWindow(
  bucketStarts: readonly Date[],
  chartWindow: TrafficChartWindow,
): ResolvedTrafficChartWindow {
  if (!bucketStarts.length) return { startIndex: 0, endIndex: 0, size: 0, maxStartIndex: 0 }
  const size = Math.max(1, Math.min(bucketStarts.length, Math.trunc(chartWindow.size) || bucketStarts.length))
  const maxStartIndex = bucketStarts.length - size
  const matchingStart = chartWindow.startAt === null ? -1 : bucketStarts.findIndex((time) => time.getTime() === chartWindow.startAt)
  let startIndex = matchingStart
  if (startIndex < 0) {
    const requestedStart = chartWindow.startAt
    if (requestedStart === null || requestedStart <= bucketStarts[0].getTime()) {
      startIndex = 0
    } else if (requestedStart >= bucketStarts[maxStartIndex].getTime()) {
      startIndex = maxStartIndex
    } else {
      let closestDistance = Number.POSITIVE_INFINITY
      startIndex = 0
      for (let index = 0; index <= maxStartIndex; index += 1) {
        const distance = Math.abs(bucketStarts[index].getTime() - requestedStart)
        if (distance < closestDistance) {
          closestDistance = distance
          startIndex = index
        }
      }
    }
  }
  const boundedStart = Math.max(0, Math.min(maxStartIndex, startIndex))
  return { startIndex: boundedStart, endIndex: boundedStart + size, size, maxStartIndex }
}

export function resizeTrafficChartWindow(
  bucketStarts: readonly Date[],
  chartWindow: TrafficChartWindow,
  direction: 'in' | 'out',
): TrafficChartWindow {
  const current = resolveTrafficChartWindow(bucketStarts, chartWindow)
  if (!current.size) return { size: 0, startAt: null }
  const size = direction === 'in'
    ? Math.max(1, Math.ceil(current.size / 3))
    : Math.min(bucketStarts.length, current.size * 3)
  const center = current.startIndex + (current.size - 1) / 2
  const startIndex = Math.max(0, Math.min(bucketStarts.length - size, Math.round(center - (size - 1) / 2)))
  return { size, startAt: bucketStarts[startIndex].getTime() }
}

export function shiftTrafficChartWindow(
  bucketStarts: readonly Date[],
  chartWindow: TrafficChartWindow,
  direction: -1 | 1,
): TrafficChartWindow {
  const current = resolveTrafficChartWindow(bucketStarts, chartWindow)
  if (!current.size || current.size >= bucketStarts.length) return chartWindow
  const step = Math.max(1, Math.floor(current.size / 2))
  const startIndex = Math.max(0, Math.min(current.maxStartIndex, current.startIndex + direction * step))
  return { size: current.size, startAt: bucketStarts[startIndex].getTime() }
}

export function selectTrafficChartWindow(
  bucketStarts: readonly Date[],
  chartWindow: TrafficChartWindow,
  startIndex: number,
  endIndex: number,
): TrafficChartWindow | null {
  const visible = resolveTrafficChartWindow(bucketStarts, chartWindow)
  if (visible.size < 2) return null
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)) return null
  const firstIndex = Math.max(0, Math.min(visible.size - 1, Math.min(startIndex, endIndex)))
  const lastIndex = Math.max(0, Math.min(visible.size - 1, Math.max(startIndex, endIndex)))
  return {
    size: lastIndex - firstIndex + 1,
    startAt: bucketStarts[visible.startIndex + firstIndex].getTime(),
  }
}

export function minuteWindowForHour(minuteStarts: readonly Date[], selectedHour: Date | undefined): TrafficChartWindow | null {
  if (!selectedHour || !minuteStarts.length) return null
  const window = resolveTrafficChartWindow(minuteStarts, { size: 60, startAt: selectedHour.getTime() })
  if (!window.size) return null
  return { size: 60, startAt: minuteStarts[window.startIndex].getTime() }
}

export function calculateTrafficZoom({
  granularity,
  direction,
  chartWindow,
  hourStarts,
  minuteStarts,
}: {
  granularity: TrafficChartGranularity
  direction: 'in' | 'out'
  chartWindow: TrafficChartWindow
  hourStarts: readonly Date[]
  minuteStarts: readonly Date[]
}): { granularity: TrafficChartGranularity; window: TrafficChartWindow } {
  const bucketStarts = granularity === 'hour' ? hourStarts : minuteStarts
  const visibleWindow = resolveTrafficChartWindow(bucketStarts, chartWindow)
  if (granularity === 'hour' && direction === 'in' && visibleWindow.size === 1) {
    const minuteWindow = minuteWindowForHour(minuteStarts, bucketStarts[visibleWindow.startIndex])
    if (minuteWindow) return { granularity: 'minute', window: minuteWindow }
  }

  const nextWindow = resizeTrafficChartWindow(bucketStarts, chartWindow, direction)
  const returnToHours = granularity === 'minute' && direction === 'out' &&
    (visibleWindow.size >= 60 || nextWindow.size > 60)
  const firstVisibleTime = bucketStarts[visibleWindow.startIndex]
  const lastVisibleTime = bucketStarts[visibleWindow.endIndex - 1]
  if (returnToHours && firstVisibleTime && lastVisibleTime) {
    const visibleHours = hourStarts.filter((hour) =>
      hour.getTime() <= lastVisibleTime.getTime() &&
      hour.getTime() + hourMilliseconds > firstVisibleTime.getTime(),
    )
    const firstVisibleHour = visibleHours[0]
    if (firstVisibleHour) {
      return {
        granularity: 'hour',
        window: { size: visibleHours.length, startAt: firstVisibleHour.getTime() },
      }
    }
  }
  return { granularity, window: nextWindow }
}

export function formatTrafficChartHour(date: Date): string {
  return trafficBucketFormatter('hour').format(date)
}

export function formatTrafficChartMinute(date: Date): string {
  return trafficBucketFormatter('minute').format(date)
}

export function trafficBucketFormatter(granularity: TrafficChartGranularity): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    ...(granularity === 'minute' ? { minute: '2-digit' as const } : {}),
    timeZoneName: 'short',
  })
}
