import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { getError, managerRequestHeaders } from '../api/http'
import type { DataControllerOptions } from '../models/config'
import type {
  ClientFilteringStatus,
  DomainFilteringStatus,
  FilteringAction,
  FilteringStatusBatch,
  FilteringTargets,
} from '../models/filtering'

function unverifiedTargets(targets: string[], checkedTargets: Set<string>): string[] {
  return targets.filter((target) => !checkedTargets.has(target))
}

function markTargetsChecked(
  domains: string[],
  clients: string[],
  checkedDomains: Set<string>,
  checkedClients: Set<string>,
) {
  for (const domain of domains) checkedDomains.add(domain)
  for (const client of clients) checkedClients.add(client)
}

async function fetchFilteringStatusBatches(
  domains: string[],
  clients: string[],
  signal: AbortSignal,
  setDomainStatuses: Dispatch<SetStateAction<Record<string, DomainFilteringStatus>>>,
  setClientStatuses: Dispatch<SetStateAction<Record<string, ClientFilteringStatus>>>,
): Promise<boolean> {
  // Apply small batches as they finish, instead of waiting for every visible domain.
  for (let index = 0; index < Math.max(domains.length, clients.length); index += 10) {
    const response = await fetch('/api/filtering/status', {
      method: 'POST',
      headers: { ...managerRequestHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domains: domains.slice(index, index + 10), clients: clients.slice(index, index + 10) }),
      signal,
    })
    if (!response.ok) throw new Error(await getError(response))
    const result = (await response.json()) as FilteringStatusBatch
    if (signal.aborted) return false
    setDomainStatuses((current) => ({
      ...current,
      ...Object.fromEntries(result.domains.map((item) => [item.domain, item])),
    }))
    setClientStatuses((current) => ({
      ...current,
      ...Object.fromEntries(result.clients.map((item) => [item.client, item])),
    }))
  }
  return true
}

export function useFilteringController(
  { config, status, hasManagerSession }: DataControllerOptions,
  targets: FilteringTargets,
) {
  const filteringKey = JSON.stringify({ domains: targets.domains, clients: targets.clients })
  const [ruleSyncing, setRuleSyncing] = useState(false)
  const [ruleMessage, setRuleMessage] = useState('')
  const [domainStatuses, setDomainStatuses] = useState<Record<string, DomainFilteringStatus>>({})
  const [clientStatuses, setClientStatuses] = useState<Record<string, ClientFilteringStatus>>({})
  const [ruleCheckError, setRuleCheckError] = useState('')
  const filteringActionInProgress = useRef(false)
  const filteringTargets = useRef({ targets, key: filteringKey })
  const checkedDomainTargets = useRef(new Set<string>())
  const checkedClientTargets = useRef(new Set<string>())
  const refreshFilteringStatus = useRef<() => void>(() => {})
  filteringTargets.current = { targets, key: filteringKey }

  const runFilteringAction = useCallback(async (action: FilteringAction, value: string, label: string) => {
    if (filteringActionInProgress.current) return
    filteringActionInProgress.current = true
    setRuleSyncing(true)
    setDomainStatuses({})
    setClientStatuses({})
    checkedDomainTargets.current.clear()
    checkedClientTargets.current.clear()
    setRuleMessage('')
    try {
      const response = await fetch('/api/filtering/action', {
        method: 'POST',
        headers: { ...managerRequestHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, value }),
      })
      if (!response.ok) throw new Error(await getError(response))
      const result = (await response.json()) as {
        rolledBack: boolean
        results: Array<{ name: string; success: boolean; error?: string; rolledBack?: boolean; rollbackError?: string }>
      }
      const failed = result.results.filter((item) => !item.success)
      const failureDetails = failed
        .filter((item) => item.error && item.error !== 'Another server rejected the action.')
        .map((item) => `${item.name}: ${item.rollbackError ?? item.error}`)
        .join(' ')
      if (!failed.length) setRuleMessage(`${label} on all ${result.results.length} servers.`)
      else if (!result.rolledBack)
        setRuleMessage(`${label} failed before changes. No server changed. ${failureDetails}`)
      else {
        const rollbackFailures = result.results.filter((item) => item.rolledBack !== true)
        setRuleMessage(
          rollbackFailures.length
            ? `${label} failed. Rollback also failed on ${rollbackFailures.map((item) => item.name).join(', ')}. ${failureDetails}`
            : `${label} failed. Changes reset on all servers. ${failureDetails}`,
        )
      }
    } catch (error) {
      setRuleMessage(error instanceof Error ? error.message : 'Could not synchronize this action.')
    } finally {
      filteringActionInProgress.current = false
      setRuleSyncing(false)
    }
  }, [])

  // A configuration change invalidates every previous server check.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server changes intentionally invalidate status.
  useEffect(() => {
    setDomainStatuses({})
    setClientStatuses({})
    checkedDomainTargets.current.clear()
    checkedClientTargets.current.clear()
  }, [config.servers])

  // biome-ignore lint/correctness/useExhaustiveDependencies: Server changes intentionally trigger new checks.
  useEffect(() => {
    if (status !== 'ready' || ruleSyncing || !hasManagerSession) {
      checkedDomainTargets.current.clear()
      checkedClientTargets.current.clear()
      refreshFilteringStatus.current = () => {}
      return
    }
    const controller = new AbortController()
    let checking = false
    let checkingKey = ''
    const checkRulesForTargets = async (domains: string[], clients: string[]) => {
      if (checking) return
      checking = true
      checkingKey = filteringTargets.current.key
      markTargetsChecked(domains, clients, checkedDomainTargets.current, checkedClientTargets.current)
      try {
        const completed = await fetchFilteringStatusBatches(
          domains,
          clients,
          controller.signal,
          setDomainStatuses,
          setClientStatuses,
        )
        if (!completed) return
        setRuleCheckError('')
      } catch (error) {
        if (controller.signal.aborted) return
        setDomainStatuses({})
        setClientStatuses({})
        checkedDomainTargets.current.clear()
        checkedClientTargets.current.clear()
        setRuleCheckError(error instanceof Error ? error.message : 'Could not check filtering rules.')
      } finally {
        checking = false
        // New log rows must not cancel checks that are already running.
        if (!controller.signal.aborted && checkingKey !== filteringTargets.current.key) checkNewRules()
      }
    }
    function checkNewRules() {
      const { targets } = filteringTargets.current
      void checkRulesForTargets(
        unverifiedTargets(targets.domains, checkedDomainTargets.current),
        unverifiedTargets(targets.clients, checkedClientTargets.current),
      )
    }
    const checkAllRules = () => {
      const { targets } = filteringTargets.current
      void checkRulesForTargets(targets.domains, targets.clients)
    }
    refreshFilteringStatus.current = checkNewRules
    checkNewRules()
    const interval = window.setInterval(checkAllRules, 15_000)
    return () => {
      controller.abort()
      window.clearInterval(interval)
      refreshFilteringStatus.current = () => {}
    }
  }, [config.servers, ruleSyncing, status, hasManagerSession])

  // biome-ignore lint/correctness/useExhaustiveDependencies: Newly visible targets trigger a check without canceling pending checks.
  useEffect(() => refreshFilteringStatus.current(), [filteringKey])

  return { ruleSyncing, ruleMessage, domainStatuses, clientStatuses, ruleCheckError, runFilteringAction }
}
