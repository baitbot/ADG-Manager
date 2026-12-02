export type QueryLogCollectionTimings = {
  dnsFetchMs: number
  databaseWriteMs: number
}

export type PerformanceSample = {
  id: string
  checkedAt: string
  status: 'online' | 'offline'
  timings?: QueryLogCollectionTimings
  frontendRequestMs?: number
}

export function mergePerformanceSample(
  previous: PerformanceSample | undefined,
  incoming: PerformanceSample,
): PerformanceSample {
  if (!previous || Date.parse(incoming.checkedAt) >= Date.parse(previous.checkedAt)) return incoming
  return {
    ...incoming,
    checkedAt: previous.checkedAt,
    status: previous.status,
    timings: previous.timings,
  }
}

export function formatPerformanceDuration(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return '—'
  return value >= 1_000 ? `${(value / 1_000).toFixed(2)} s` : `${value.toFixed(2)} ms`
}
