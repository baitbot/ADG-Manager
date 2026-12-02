import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { fetchDashboardRanking } from '../api/queryLogs'
import type { AdGuardServerConfig } from '../models/config'
import type { DashboardRankingRequest, DashboardRankingScope, DashboardRankingTarget } from '../models/dashboard'
import {
  queryDomainName,
  queryEntryKey,
  queryLogLink,
  queryRecord,
  queryTimestamp,
  rankedQueryDomain,
} from '../models/queryLogs'

type RankingSelection = DashboardRankingTarget & { count: number; scope: DashboardRankingScope }

function serverLink(address?: string): string | undefined {
  if (!address) return
  try {
    const url = new URL(address)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href
  } catch {
    return undefined
  }
}

export function DashboardRankingDetails({
  selection,
  servers,
  onClose,
}: Readonly<{ selection: RankingSelection; servers: AdGuardServerConfig[]; onClose: () => void }>) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [result, setResult] = useState<DashboardRankingRequest[] | string | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const previousOverflow = document.body.style.overflow
    const previousFocus = document.activeElement
    dialog.showModal()
    document.body.style.overflow = 'hidden'
    return () => {
      dialog.close()
      document.body.style.overflow = previousOverflow
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void fetchDashboardRanking(selection, selection.scope, signal).then(
      (requests) => {
        if (!signal.aborted) setResult(requests)
      },
      (error: unknown) => {
        if (!signal.aborted) setResult(error instanceof Error ? error.message : 'Could not load ranking details.')
      },
    )
    return () => controller.abort()
  }, [selection])

  const { count, kind, outcome, value } = selection
  const hostname =
    kind === 'client' && Array.isArray(result)
      ? result
          .map(({ entry }) => queryRecord(entry.client_info).name)
          .find((name): name is string => typeof name === 'string' && name.trim() !== '')
          ?.trim()
      : undefined
  return (
    <dialog
      ref={dialogRef}
      className="row-details-backdrop ranking-details"
      aria-labelledby="ranking-details-title"
      aria-describedby="ranking-details-summary"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <section className="row-details-dialog">
        <header>
          <div>
            <span className="section-kicker">{kind === 'domain' ? 'DOMAIN' : 'CLIENT IP'}</span>
            <h2 id="ranking-details-title">{value}</h2>
            {hostname && <p>Hostname: {hostname}</p>}
            <p id="ranking-details-summary">
              {count.toLocaleString()} {outcome} {count === 1 ? 'request' : 'requests'} in the dashboard’s 24-hour
              window
            </p>
          </div>
          <button type="button" className="icon-button" aria-label="Close ranking details" onClick={onClose}>
            <X size={17} />
          </button>
        </header>
        <div className="ranking-details-body">
          <h3>Recent matching requests</h3>
          {result === null && (
            <p><output>Loading matching requests…</output></p>
          )}
          {typeof result === 'string' && <p role="alert">{result}</p>}
          {Array.isArray(result) &&
            (result.length > 0 ? (
              <ul>
                {result.map(({ serverId, serverName, entry }) => {
                  const question = queryRecord(entry.question)
                  const time = queryTimestamp(entry)
                  const client = typeof entry.client === 'string' ? entry.client.trim() : ''
                  const domain = rankedQueryDomain(question)
                  const counterpart = (kind === 'domain' ? client : queryDomainName(question)) || '—'
                  const label = kind === 'domain' ? 'Client' : 'Domain'
                  const queryHref =
                    domain && client && domain !== '—' && client !== '—'
                      ? queryLogLink({ domain, client, outcome, server: serverId, ...selection.scope.range })
                      : undefined
                  const serverHref = serverLink(servers.find((server) => server.id === serverId)?.url)
                  return (
                    <li key={queryEntryKey(entry, serverId)}>
                      <strong>
                        {label}:{' '}
                        {queryHref ? (
                          <a
                            href={queryHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="View matching DNS requests"
                          >
                            {counterpart}
                          </a>
                        ) : (
                          counterpart
                        )}
                      </strong>
                      <span>
                        <time dateTime={time.toISOString()}>{time.toLocaleString()}</time> ·{' '}
                        {serverHref ? (
                          <a href={serverHref} target="_blank" rel="noopener noreferrer" title="Open AdGuard Home">
                            {serverName}
                          </a>
                        ) : (
                          serverName
                        )}
                      </span>
                      <span>
                        {[question.type, entry.reason]
                          .filter((detail) => typeof detail === 'string' && detail)
                          .join(' · ')}
                      </span>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p>No matching requests are currently retained.</p>
            ))}
        </div>
      </section>
    </dialog>
  )
}
