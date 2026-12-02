import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DataControllerOptions } from '../models/config'
import { mergePerformanceSample } from '../models/performance'
import type { PerformanceSample } from '../models/performance'

type PerformanceMetricsReporter = {
  report: (samples: PerformanceSample[]) => void
  clear: () => void
}

export const PerformanceMetricsContext = createContext<PerformanceMetricsReporter | null>(null)

export function usePerformanceMetricsController({ config, status, hasManagerSession }: DataControllerOptions) {
  const scope = useMemo(() => ({ config, status, hasManagerSession }), [config, status, hasManagerSession])
  const activeScope = useRef<typeof scope | null>(scope)
  const [state, setState] = useState<{ scope: typeof scope; samples: PerformanceSample[] }>({ scope, samples: [] })

  // Invalidate publishers before child polling effects run for the next configuration/session.
  useLayoutEffect(() => {
    activeScope.current = scope
    return () => {
      activeScope.current = null
    }
  }, [scope])

  const report = useCallback(
    (samples: PerformanceSample[]) => {
      if (activeScope.current !== scope || !scope.hasManagerSession || scope.status !== 'ready') return
      const enabledIds = new Set(scope.config.servers.filter((server) => server.enabled).map((server) => server.id))
      const accepted = samples.filter((sample) => enabledIds.has(sample.id))
      if (!accepted.length) return
      setState((current) => {
        if (activeScope.current !== scope) return current
        const samplesById = new Map(
          (current.scope === scope ? current.samples : []).map((sample) => [sample.id, sample]),
        )
        for (const sample of accepted) {
          samplesById.set(sample.id, mergePerformanceSample(samplesById.get(sample.id), sample))
        }
        return {
          scope,
          samples: [...samplesById.values()],
        }
      })
    },
    [scope],
  )

  const clear = useCallback(() => {
    setState((current) => (activeScope.current === scope ? { scope, samples: [] } : current))
  }, [scope])

  const reporter = useMemo(() => ({ report, clear }), [report, clear])
  return { samples: state.scope === scope ? state.samples : [], reporter }
}

export function usePerformanceMetricsReporter() {
  return useContext(PerformanceMetricsContext)
}
