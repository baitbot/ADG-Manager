import {
  AlertCircle,
  Ban,
  FileText,
  ListFilter,
  Pause,
  Play,
  Search,
  Server,
  Settings,
  ShieldCheck,
  UserCheck,
  UserX,
  X,
} from 'lucide-react'
import {
  type ReactNode,
  type UIEvent,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { DatePicker } from '../components/DatePicker'
import { LoadingStatus, QueryLogSkeleton } from '../components/LoadingSkeletons'
import { useFilteringController } from '../controllers/useFilteringController'
import { useQueryLogController } from '../controllers/useQueryLogController'
import type { ConfigStatus, DataPageProps } from '../models/config'
import type { DomainFilteringState, FilteringAction, FilteringTargets } from '../models/filtering'
import type { QueryLogDateRange, QueryLogRecord, QueryLogServerResult } from '../queryLogs'
import {
  formatQueryLatency,
  queryDomain,
  queryEntryElapsed,
  queryEntryKey,
  queryLogDateRange,
  queryLogQuickDates,
  queryRecord,
  queryResult,
  queryTimestamp,
  readQueryLogLink,
  serverColor,
} from '../queryLogs'

const queryLogCompactQuery = '(max-width: 767px)'

type QueryLogStatusMessagesProps = {
  ruleMessage: string
  ruleCheckError: string
  hasManagerSession: boolean
  ruleSyncing: boolean
}

function QueryLogStatusMessages({
  ruleMessage,
  ruleCheckError,
  hasManagerSession,
  ruleSyncing,
}: Readonly<QueryLogStatusMessagesProps>) {
  return (
    <>
      {ruleMessage && <output className="query-log-error">{ruleMessage}</output>}
      {ruleCheckError && (
        <output className="query-log-error">
          <AlertCircle size={14} /> {ruleCheckError} Toggles are disabled until all servers can be checked.
        </output>
      )}
      {!hasManagerSession && (
        <div className="query-log-error" role="note">
          <AlertCircle size={14} />
          <span>
            Enter the manager&apos;s <code>CONFIG_WRITE_TOKEN</code> in Settings to view DNS logs and enable actions.
            Manager session expires after 60 days.
          </span>
        </div>
      )}
      {ruleSyncing && (
        <output className="query-log-error">
          <AlertCircle size={14} /> Actions temporarily disabled while changes sync across servers.
        </output>
      )}
    </>
  )
}

function QueryLogConfigState({
  status,
  error,
  serverCount,
  onOpenSettings,
}: Readonly<{
  status: ConfigStatus
  error: string
  serverCount: number
  onOpenSettings: () => void
}>) {
  return (
    <>
      {status === 'error' && (
        <div className="logs-empty-state">
          <AlertCircle size={22} />
          <strong>Could not load configuration</strong>
          <span>{error}</span>
        </div>
      )}
      {status === 'needs-token' && (
        <div className="logs-empty-state" role="note">
          <AlertCircle size={22} />
          <strong>Manager token required</strong>
          <span>{error || 'Enter the manager token in Settings to view query logs.'}</span>
          <button type="button" className="button button-outline" onClick={onOpenSettings}>
            <Settings size={14} /> Open settings
          </button>
        </div>
      )}
      {status === 'ready' && serverCount === 0 && (
        <div className="logs-empty-state">
          <Server size={22} />
          <strong>No AdGuard servers configured</strong>
          <span>Add an instance in Settings to begin connecting your DNS servers.</span>
          <button type="button" className="button button-primary" onClick={onOpenSettings}>
            <Settings size={14} /> Open settings
          </button>
        </div>
      )}
    </>
  )
}

export function domainToggle(state: DomainFilteringState | undefined, domain: string) {
  const blocked = state === 'blocked'
  let description = `${blocked ? 'Blocked' : 'Allowed'} on all enabled servers`
  if (state === 'mixed') {
    description = 'Servers have different rules for this domain. Block it on all enabled servers.'
  } else if (state === 'unknown') {
    description = 'Disabled: could not verify filtering rules on every enabled server'
  } else if (!state) {
    description = 'Disabled: checking filtering rules on all enabled servers'
  }
  return {
    action: blocked ? ('allow-domain' as const) : ('block-domain' as const),
    label: `${blocked ? 'Unblock' : 'Block'} ${domain} on all enabled servers`,
    message: `${blocked ? 'Unblocked' : 'Blocked'} ${domain}`,
    disabled: !state || state === 'unknown',
    description,
  }
}

export function clientToggle(state: DomainFilteringState | undefined, client: string) {
  const blocked = state === 'blocked'
  let description = `${blocked ? 'Blocked' : 'Allowed'} on all enabled servers`
  if (state === 'mixed') {
    description = 'Servers have different access rules for this client.'
  } else if (state === 'unknown') {
    description = 'Disabled: client access is unavailable or requires editing a network rule in AdGuard Home'
  } else if (!state) {
    description = 'Disabled: checking client access on all enabled servers'
  }
  return {
    action: blocked ? ('allow-client' as const) : ('block-client' as const),
    label: `${blocked ? 'Allow' : 'Block'} client ${client} on all enabled servers`,
    message: `${blocked ? 'Allowed' : 'Blocked'} client ${client}`,
    disabled: !state || state === 'unknown',
    description,
  }
}

export function filteringActionTitle(
  hasManagerSession: boolean,
  ruleSyncing: boolean,
  value: string,
  kind: 'domain' | 'client',
  toggle: { description: string; label: string },
): string {
  if (!hasManagerSession) return 'Disabled: connect the manager session in Settings'
  if (ruleSyncing) return 'Disabled: action sync is in progress'
  if (!value || value === '—') return `Disabled: query has no ${kind}`
  return `${toggle.description}. ${toggle.label}`
}

export function compareFilteringTargets(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

export function rowIndexAtOffset(offsets: number[], position: number): number {
  let low = 0
  let high = Math.max(0, offsets.length - 1)
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (offsets[middle + 1] <= position) low = middle + 1
    else high = middle
  }
  return low
}

export function querySourceClass(status?: QueryLogServerResult['status']): string {
  if (status === 'online') return 'source-online'
  if (status === 'offline') return 'source-offline'
  return ''
}

export function querySourceLabel(status?: QueryLogServerResult['status']): string {
  if (status === 'offline') return ' · Offline'
  if (status === 'online') return ' · Online'
  return ' · Checking'
}

export function checkedStatusTitle(
  error: string | undefined,
  lastUpdated: Date | null,
  checkedAt: string | undefined,
): string {
  if (error) return error
  if (lastUpdated) return `Checked ${lastUpdated.toLocaleTimeString()}`
  if (checkedAt) return `Checked ${new Date(checkedAt).toLocaleTimeString()}`
  return 'Waiting for check'
}

export function queryLogFeedState(lastUpdated: Date | null, loading: boolean): string {
  if (lastUpdated) return `Updated ${lastUpdated.toLocaleTimeString()}`
  return loading ? 'Connecting…' : 'Waiting for first check'
}

export function queryLogEmptyState(activeFilters: boolean, hasOfflineSource: boolean, loading: boolean) {
  if (activeFilters) return { title: 'No matching requests', description: 'Try changing or clearing your filters.' }
  if (hasOfflineSource)
    return {
      title: 'No query logs available',
      description: 'Check the affected server connection and credentials above.',
    }
  if (loading) return { title: 'Fetching query logs…', description: 'New requests will appear here as they arrive.' }
  return { title: 'No recent DNS requests', description: 'New requests will appear here as they arrive.' }
}

function queryLogRecordCountLabel(total: number, loaded: number, matching: number, activeFilters: boolean): string {
  const label = `${total} records`
  if (activeFilters) return `${label} · ${matching} matching loaded`
  if (loaded < total) return `${label} · ${loaded} loaded`
  return label
}

function renderQueryLogResults({
  initialLoading,
  hasEntries,
  tableScrollRef,
  handleTableScroll,
  topSpacerHeight,
  tableRows,
  bottomSpacerHeight,
  emptyState,
  activeFilters,
  clearFilters,
}: {
  initialLoading: boolean
  hasEntries: boolean
  tableScrollRef: { current: HTMLDivElement | null }
  handleTableScroll: (event: UIEvent<HTMLDivElement>) => void
  topSpacerHeight: number
  tableRows: ReactNode
  bottomSpacerHeight: number
  emptyState: { title: string; description: string }
  activeFilters: boolean
  clearFilters: () => void
}): ReactNode {
  if (initialLoading) return <QueryLogSkeleton />
  if (hasEntries)
    return (
      <div ref={tableScrollRef} className="table-scroll" onScroll={handleTableScroll}>
        <table className="query-log-table">
          <caption className="sr-only">DNS requests, newest first</caption>
          <thead>
            <tr>
              <th className="time-col">TIME</th>
              <th>SERVER</th>
              <th className="domain-col">DOMAIN</th>
              <th>CLIENT</th>
              <th className="type-col">TYPE</th>
              <th>RESULT</th>
              <th className="latency-col">LATENCY</th>
              <th className="action-col">ACTION</th>
            </tr>
          </thead>
          <tbody>
            {topSpacerHeight > 0 && (
              <tr className="table-virtual-spacer" style={{ height: topSpacerHeight }} inert>
                <td colSpan={8} />
              </tr>
            )}
            {tableRows}
            {bottomSpacerHeight > 0 && (
              <tr className="table-virtual-spacer" style={{ height: bottomSpacerHeight }} inert>
                <td colSpan={8} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    )
  return (
    <div className="logs-empty-state">
      <FileText size={22} />
      <strong>{emptyState.title}</strong>
      <span>{emptyState.description}</span>
      {activeFilters && (
        <button type="button" className="button button-quiet" onClick={clearFilters}>
          Clear filters
        </button>
      )}
    </div>
  )
}

export function QueryLogPage({ config, status, error, hasManagerSession, onOpenSettings }: Readonly<DataPageProps>) {
  const [linkedQuery, setLinkedQuery] = useState(() => readQueryLogLink(globalThis.window?.location.hash ?? ''))
  const [searchText, setSearchText] = useState('')
  const [live, setLive] = useState(!linkedQuery)
  const deferredSearchText = useDeferredValue(searchText)
  const [serverFilter, setServerFilter] = useState('all')
  const [resultFilter, setResultFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false)
  const [dateFrom, setDateFrom] = useState('')
  const [dateThrough, setDateThrough] = useState('')
  const [dateRange, setDateRange] = useState<QueryLogDateRange | undefined>(
    () => linkedQuery && { start: linkedQuery.start, end: linkedQuery.end },
  )
  const [dateError, setDateError] = useState('')
  const { sources, lastUpdated, loading, fetchError, newEntryKeys, resetQueryLogFeed, loadOlderLogs, initialLoading } =
    useQueryLogController({ config, status, hasManagerSession }, live, dateRange, linkedQuery)
  const tableRowElements = useRef(new Map<string, HTMLTableRowElement>())
  const tableRowRefCallbacks = useRef(new Map<string, (element: HTMLTableRowElement | null) => void>())
  const tableRowResizeObserver = useRef<ResizeObserver | null>(null)
  const tableRowHeights = useRef(new Map<string, number>())
  const tableScrollRef = useRef<HTMLDivElement>(null)
  const [tableViewport, setTableViewport] = useState({ scrollTop: 0, height: 600 })
  const [tableRowHeightVersion, setTableRowHeightVersion] = useState(0)
  const [compactTable, setCompactTable] = useState(false)
  const [rowMenu, setRowMenu] = useState<{
    x: number
    y: number
    entry: QueryLogRecord
    source: QueryLogServerResult
  } | null>(null)
  const [detailsRow, setDetailsRow] = useState<{ entry: QueryLogRecord; source: QueryLogServerResult } | null>(null)
  const detailsDialogRef = useRef<HTMLDialogElement>(null)
  const [copyNotice, setCopyNotice] = useState('')

  const isRowAvailable = (row: typeof detailsRow): boolean =>
    !!row &&
    hasManagerSession &&
    sources.some(
      (source) =>
        source.id === row.source.id &&
        source.entries.some((entry) => queryEntryKey(entry, source.id) === queryEntryKey(row.entry, source.id)),
    )
  const rowMenuAvailable = isRowAvailable(rowMenu)
  const detailsRowAvailable = isRowAvailable(detailsRow)
  useEffect(() => {
    if (!rowMenuAvailable) setRowMenu(null)
    if (!detailsRowAvailable) setDetailsRow(null)
  }, [rowMenuAvailable, detailsRowAvailable])

  const changeDateRange = (range: QueryLogDateRange | undefined) => {
    if (range?.start === dateRange?.start && range?.end === dateRange?.end) return
    resetQueryLogFeed()
    setDateRange(range)
  }

  const clearFilters = () => {
    if (linkedQuery) {
      setLinkedQuery(undefined)
      setLive(true)
      window.history.replaceState(null, '', '#logs')
    }
    setSearchText('')
    setServerFilter('all')
    setResultFilter('all')
    setTypeFilter('all')
    setDateFrom('')
    setDateThrough('')
    setDateError('')
    changeDateRange(undefined)
  }

  const openRowMenu = useCallback((x: number, y: number, entry: QueryLogRecord, source: QueryLogServerResult) => {
    setRowMenu({
      x: Math.max(8, Math.min(x, window.innerWidth - 248)),
      y: Math.max(8, Math.min(y, window.innerHeight - 410)),
      entry,
      source,
    })
  }, [])

  const copyQueryValue = useCallback(async (value: string, label: string) => {
    try {
      await copyTextToClipboard(value)
      setCopyNotice(`${label} copied`)
    } catch {
      setCopyNotice('Clipboard access was denied')
    }
    setRowMenu(null)
  }, [])

  useEffect(() => {
    if (!rowMenu && !detailsRow) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setRowMenu(null)
        setDetailsRow(null)
      }
    }
    const closeMenuOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.query-row-context-menu')) setRowMenu(null)
    }
    window.addEventListener('keydown', closeOnEscape)
    window.addEventListener('pointerdown', closeMenuOutside)
    return () => {
      window.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('pointerdown', closeMenuOutside)
    }
  }, [detailsRow, rowMenu])

  useEffect(() => {
    if (!copyNotice) return
    const timeout = window.setTimeout(() => setCopyNotice(''), 2_000)
    return () => window.clearTimeout(timeout)
  }, [copyNotice])

  useEffect(() => {
    if (!detailsRow) return
    const dialog = detailsDialogRef.current
    if (!dialog) return
    const previousFocus = document.activeElement
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    return () => {
      dialog.close()
      document.body.style.overflow = previousOverflow
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [detailsRow])

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset scroll position when query filters change.
  useEffect(() => {
    tableScrollRef.current?.scrollTo({ top: 0 })
    setTableViewport((current) => ({ ...current, scrollTop: 0 }))
  }, [searchText, serverFilter, resultFilter, typeFilter, dateRange])

  useEffect(() => {
    const media = window.matchMedia(queryLogCompactQuery)
    const updateLayout = () => setCompactTable(media.matches)
    updateLayout()
    media.addEventListener('change', updateLayout)
    return () => media.removeEventListener('change', updateLayout)
  }, [])

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((observations) => {
      let changed = false
      for (const observation of observations) {
        const element = observation.target as HTMLTableRowElement
        const rowKey = element.dataset.rowKey
        if (!rowKey) continue
        const style = window.getComputedStyle(element)
        const margins = Number.parseFloat(style.marginTop) + Number.parseFloat(style.marginBottom)
        const height = Math.ceil(element.getBoundingClientRect().height + (Number.isFinite(margins) ? margins : 0))
        const cacheKey = `${compactTable ? 'compact' : 'wide'}:${rowKey}`
        if (Math.abs((tableRowHeights.current.get(cacheKey) ?? 0) - height) < 2) continue
        tableRowHeights.current.set(cacheKey, height)
        changed = true
      }
      if (changed) setTableRowHeightVersion((version) => version + 1)
    })
    tableRowResizeObserver.current = observer
    for (const element of tableRowElements.current.values()) observer.observe(element)
    return () => {
      observer.disconnect()
      tableRowResizeObserver.current = null
    }
  }, [compactTable])

  const getTableRowRef = useCallback((rowKey: string) => {
    const callbacks = tableRowRefCallbacks.current
    const existing = callbacks.get(rowKey)
    if (existing) return existing
    const callback = (element: HTMLTableRowElement | null) => {
      if (element) {
        element.dataset.rowKey = rowKey
        tableRowElements.current.set(rowKey, element)
        tableRowResizeObserver.current?.observe(element)
      } else {
        const previous = tableRowElements.current.get(rowKey)
        if (previous) tableRowResizeObserver.current?.unobserve(previous)
        tableRowElements.current.delete(rowKey)
        callbacks.delete(rowKey)
      }
    }
    callbacks.set(rowKey, callback)
    return callback
  }, [])

  const entries = useMemo(
    () =>
      sources
        .flatMap((source) =>
          source.entries.map((entry) => {
            const question = queryRecord(entry.question)
            const clientInfo = queryRecord(entry.client_info)
            const resultLabel = queryResult(typeof entry.reason === 'string' ? entry.reason : '')
            const queryType = typeof question.type === 'string' ? question.type : '—'
            const clientName = typeof clientInfo.name === 'string' ? clientInfo.name : ''
            const client = typeof entry.client === 'string' ? entry.client : '—'
            const domain = typeof question.name === 'string' ? question.name : '—'
            const time = queryTimestamp(entry)
            return {
              entry,
              source,
              rowKey: queryEntryKey(entry, source.id),
              time,
              timestamp: time.getTime(),
              domain,
              queryType,
              resultLabel,
              clientName,
              client,
              elapsed: queryEntryElapsed(entry),
              searchableText: [source.name, domain, queryType, clientName, client, resultLabel.label]
                .join(' ')
                .toLowerCase(),
            }
          }),
        )
        .sort((a, b) => b.timestamp - a.timestamp),
    [sources],
  )
  const totalRecords = sources.reduce((total, source) => total + (source.total ?? source.entries.length), 0)
  const queryTypes = useMemo(() => {
    const types = new Set(entries.map(({ queryType }) => queryType).filter((type) => type !== '—'))
    if (typeFilter !== 'all') types.add(typeFilter)
    return [...types].sort((left, right) => left.localeCompare(right))
  }, [entries, typeFilter])
  const filteredEntries = useMemo(() => {
    const normalizedSearch = deferredSearchText.trim().toLowerCase()
    return entries.filter((row) => {
      return (
        (serverFilter === 'all' || row.source.id === serverFilter) &&
        (resultFilter === 'all' || row.resultLabel.className === resultFilter) &&
        (typeFilter === 'all' || row.queryType === typeFilter) &&
        (!normalizedSearch || row.searchableText.includes(normalizedSearch))
      )
    })
  }, [deferredSearchText, entries, resultFilter, serverFilter, typeFilter])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Rebind when virtual rows appear or disappear.
  useEffect(() => {
    const element = tableScrollRef.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const updateViewport = () =>
      setTableViewport((current) =>
        current.height === element.clientHeight
          ? current
          : { scrollTop: element.scrollTop, height: element.clientHeight },
      )
    updateViewport()
    const observer = new ResizeObserver(updateViewport)
    observer.observe(element)
    return () => observer.disconnect()
  }, [filteredEntries.length > 0])
  const estimatedRowHeight = compactTable ? 250 : 44
  // biome-ignore lint/correctness/useExhaustiveDependencies: Row measurements update through this version state.
  const rowOffsets = useMemo(() => {
    const offsets = new Array<number>(filteredEntries.length + 1)
    offsets[0] = 0
    for (let index = 0; index < filteredEntries.length; index += 1) {
      const rowKey = filteredEntries[index].rowKey
      const height = tableRowHeights.current.get(`${compactTable ? 'compact' : 'wide'}:${rowKey}`)
      offsets[index + 1] = offsets[index] + (height ?? estimatedRowHeight)
    }
    return offsets
  }, [compactTable, estimatedRowHeight, filteredEntries, tableRowHeightVersion])
  const overscan = Math.max(tableViewport.height, estimatedRowHeight * 8)
  const firstVirtualIndex = Math.min(
    filteredEntries.length,
    rowIndexAtOffset(rowOffsets, Math.max(0, tableViewport.scrollTop - overscan)),
  )
  const afterVirtualIndex = Math.min(
    filteredEntries.length,
    rowIndexAtOffset(rowOffsets, tableViewport.scrollTop + tableViewport.height + overscan) + 1,
  )
  const visibleEntries = useMemo(
    () => filteredEntries.slice(firstVirtualIndex, afterVirtualIndex),
    [afterVirtualIndex, filteredEntries, firstVirtualIndex],
  )
  const topSpacerHeight = rowOffsets[firstVirtualIndex] ?? 0
  const bottomSpacerHeight = Math.max(
    0,
    (rowOffsets[filteredEntries.length] ?? 0) - (rowOffsets[afterVirtualIndex] ?? 0),
  )
  const activeFilters = [
    Boolean(searchText),
    serverFilter !== 'all',
    resultFilter !== 'all',
    typeFilter !== 'all',
    Boolean(dateRange),
    Boolean(linkedQuery),
  ].includes(true)
  const serverIds = useMemo(() => config.servers.map((server) => server.id), [config.servers])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Virtual rows receive refs when the visible slice changes.
  useEffect(() => {
    for (const [rowKey, element] of tableRowElements.current) {
      element.classList.toggle('log-row-new', newEntryKeys.has(rowKey))
    }
  }, [newEntryKeys, visibleEntries])

  const filteringTargets: FilteringTargets = {
    domains: [...new Set(visibleEntries.map((row) => row.domain).filter((domain) => domain && domain !== '—'))].sort(
      compareFilteringTargets,
    ),
    clients: [...new Set(visibleEntries.map((row) => row.client).filter((client) => client && client !== '—'))].sort(
      compareFilteringTargets,
    ),
  }
  const {
    ruleSyncing,
    ruleMessage,
    domainStatuses,
    clientStatuses,
    ruleCheckError,
    runFilteringAction: applyFilteringAction,
  } = useFilteringController({ config, status, hasManagerSession }, filteringTargets)
  const runFilteringAction = useCallback(
    (action: FilteringAction, value: string, label: string) => {
      setRowMenu(null)
      return applyFilteringAction(action, value, label)
    },
    [applyFilteringAction],
  )

  const handleTableScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      const element = event.currentTarget
      setTableViewport({ scrollTop: element.scrollTop, height: element.clientHeight })
      if (
        element.scrollHeight - element.scrollTop - element.clientHeight <
        Math.max(element.clientHeight, estimatedRowHeight * 8)
      )
        void loadOlderLogs()
    },
    [estimatedRowHeight, loadOlderLogs],
  )

  const tableRows = useMemo(
    () =>
      visibleEntries.map(
        ({ entry, source, rowKey, time, domain, queryType, resultLabel, clientName, client, elapsed }) => {
          const showRowMenu = (x: number, y: number) => openRowMenu(x, y, entry, source)
          const domainStatus = domainStatuses[domain]
          const toggle = domainToggle(domainStatus?.state, domain)
          const clientStatus = clientStatuses[client]
          const clientAction = clientToggle(clientStatus?.state, client)
          return (
            <tr
              ref={getTableRowRef(rowKey)}
              className={`log-row log-row-${resultLabel.className}`}
              key={rowKey}
              onContextMenu={(event) => {
                event.preventDefault()
                showRowMenu(event.clientX, event.clientY)
              }}
            >
              <td className="time-cell" data-label="Time" title={time.toLocaleString()}>
                {dateRange ? time.toLocaleString() : time.toLocaleTimeString()}
              </td>
              <td data-label="Server">
                <span className="server-cell" title={source.name}>
                  <i className="server-dot" style={{ backgroundColor: serverColor(source.id, serverIds) }} />
                  <button
                    type="button"
                    className="quick-filter server-quick-filter"
                    title={`Filter by server ${source.name}`}
                    aria-label={`Filter by server ${source.name}`}
                    onClick={() => setServerFilter(source.id)}
                  >
                    {source.name}
                  </button>
                </span>
              </td>
              <td data-label="Domain">
                <span className="query-domain-cell">
                  <button
                    type="button"
                    className="quick-filter domain-text"
                    title={`Filter by domain ${domain}`}
                    aria-label={`Filter by domain ${domain}`}
                    onClick={() => setSearchText(domain)}
                  >
                    {domain}
                  </button>
                  <button
                    type="button"
                    className="icon-button query-details-trigger"
                    aria-label={`View details for ${domain}`}
                    onClick={() => setDetailsRow({ entry, source })}
                  >
                    <FileText size={18} />
                  </button>
                </span>
              </td>
              <td data-label="Client" title={clientName ? `${clientName} · ${client}` : client}>
                <span className="client-values">
                  {(clientName || client !== '—') && (
                    <button
                      type="button"
                      className="quick-filter client-name"
                      title={`Filter by ${clientName ? 'client' : 'client IP'} ${clientName || client}`}
                      aria-label={`Filter by ${clientName ? 'client' : 'client IP'} ${clientName || client}`}
                      onClick={() => setSearchText(clientName || client)}
                    >
                      {clientName || client}
                    </button>
                  )}
                  {clientName && client !== '—' && (
                    <button
                      type="button"
                      className="quick-filter client-ip"
                      title={`Filter by client IP ${client}`}
                      aria-label={`Filter by client IP ${client}`}
                      onClick={() => setSearchText(client)}
                    >
                      {client}
                    </button>
                  )}
                </span>
              </td>
              <td data-label="Type">
                <span className="query-type">{queryType}</span>
              </td>
              <td data-label="Result">
                <span className={`result-badge ${resultLabel.className}`}>{resultLabel.label}</span>
              </td>
              <td data-label="Latency" className="latency-cell">
                {elapsed ? formatQueryLatency(elapsed) : '—'}
              </td>
              <td data-label="Action" className="query-action-cell">
                <span className="query-row-actions">
                  <button
                    type="button"
                    className="icon-button query-actions-button"
                    title={filteringActionTitle(hasManagerSession, ruleSyncing, domain, 'domain', toggle)}
                    aria-label={toggle.disabled ? toggle.description : toggle.label}
                    disabled={ruleSyncing || !hasManagerSession || !domain || domain === '—' || toggle.disabled}
                    onClick={() => void runFilteringAction(toggle.action, domain, toggle.message)}
                  >
                    {domainStatus?.state === 'blocked' ? <ShieldCheck size={14} /> : <Ban size={14} />}
                  </button>
                  {domainStatus?.state === 'mixed' && (
                    <button
                      type="button"
                      className="icon-button query-actions-button"
                      title={`Servers have different rules. Unblock ${domain} on all enabled servers`}
                      aria-label={`Unblock ${domain} on all enabled servers`}
                      disabled={ruleSyncing || !hasManagerSession}
                      onClick={() => void runFilteringAction('allow-domain', domain, `Unblocked ${domain}`)}
                    >
                      <ShieldCheck size={14} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button query-actions-button"
                    title={filteringActionTitle(hasManagerSession, ruleSyncing, client, 'client', clientAction)}
                    aria-label={clientAction.disabled ? clientAction.description : clientAction.label}
                    disabled={ruleSyncing || !hasManagerSession || !client || client === '—' || clientAction.disabled}
                    onClick={() => void runFilteringAction(clientAction.action, client, clientAction.message)}
                  >
                    {clientStatus?.state === 'blocked' ? <UserCheck size={14} /> : <UserX size={14} />}
                  </button>
                  {clientStatus?.state === 'mixed' && (
                    <button
                      type="button"
                      className="icon-button query-actions-button"
                      title={`Servers have different access rules. Allow client ${client} on all enabled servers`}
                      aria-label={`Allow client ${client} on all enabled servers`}
                      disabled={ruleSyncing || !hasManagerSession}
                      onClick={() => void runFilteringAction('allow-client', client, `Allowed client ${client}`)}
                    >
                      <UserCheck size={14} />
                    </button>
                  )}
                </span>
              </td>
            </tr>
          )
        },
      ),
    [
      clientStatuses,
      domainStatuses,
      getTableRowRef,
      openRowMenu,
      ruleSyncing,
      runFilteringAction,
      visibleEntries,
      hasManagerSession,
      serverIds,
      dateRange,
    ],
  )

  const menuQuestion = rowMenu ? queryRecord(rowMenu.entry.question) : {}
  const menuDomain = typeof menuQuestion.name === 'string' ? menuQuestion.name : '—'
  const menuClient = typeof rowMenu?.entry.client === 'string' ? rowMenu.entry.client : ''
  const menuRowJson = rowMenu
    ? JSON.stringify({ server: { id: rowMenu.source.id, name: rowMenu.source.name }, query: rowMenu.entry }, null, 2)
    : ''
  const emptyState = queryLogEmptyState(
    activeFilters,
    sources.some((source) => source.status === 'offline'),
    loading,
  )
  const feedState = queryLogFeedState(lastUpdated, loading)
  const recordCountLabel = queryLogRecordCountLabel(totalRecords, entries.length, filteredEntries.length, activeFilters)
  const queryLogResults = renderQueryLogResults({
    initialLoading,
    hasEntries: filteredEntries.length > 0,
    tableScrollRef,
    handleTableScroll,
    topSpacerHeight,
    tableRows,
    bottomSpacerHeight,
    emptyState,
    activeFilters,
    clearFilters,
  })
  const today = new Date()
  const enabledServers = config.servers.filter(
    (server) => server.enabled && (!linkedQuery || server.id === linkedQuery.server),
  )
  const quickDateRanges = advancedFiltersOpen
    ? ([3, 7, 30] as const).map((days) => {
        const dates = queryLogQuickDates(days, today)
        return { days, ...dates, range: queryLogDateRange(dates.from, dates.through) }
      })
    : []

  return (
    <>
      <section className="page-heading">
        <div className="log-heading-status">
          <span className={`feed-indicator ${live ? 'is-live' : ''}`}>
            <i />
            {live ? 'POLLING · 1 SEC' : 'PAUSED'}
          </span>
          <span className="configured-count">
            <Server size={14} /> {enabledServers.length} enabled
          </span>
        </div>
      </section>
      <section className="log-panel" aria-labelledby="requests-title">
        <LoadingStatus loading={initialLoading} label="Loading DNS requests…" />
        <div className="panel-topline">
          <div className="panel-title">
            <h2 id="requests-title">DNS requests</h2>
            <span className="row-count">{recordCountLabel}</span>
          </div>
          <div className="panel-actions">
            <span className="feed-state">{feedState}</span>
            <button
              type="button"
              className="button button-quiet"
              onClick={() => setLive((value) => !value)}
              disabled={status !== 'ready'}
            >
              {live ? (
                <>
                  <Pause size={13} /> Pause
                </>
              ) : (
                <>
                  <Play size={13} /> Resume
                </>
              )}
            </button>
          </div>
        </div>
        {status !== 'loading' && (
          <QueryLogStatusMessages
            ruleMessage={ruleMessage}
            ruleCheckError={ruleCheckError}
            hasManagerSession={hasManagerSession}
            ruleSyncing={ruleSyncing}
          />
        )}
        {linkedQuery && status === 'ready' && (
          <p className="linked-query-scope">
            {enabledServers.length > 0 ? (
              <>
                Showing {linkedQuery.outcome} requests for <strong>{linkedQuery.domain}</strong> from{' '}
                <strong>{linkedQuery.client}</strong> on <strong>{enabledServers[0].name || linkedQuery.server}</strong>
                .
              </>
            ) : (
              <>
                The linked DNS server <strong>{linkedQuery.server}</strong> is no longer enabled.
              </>
            )}
          </p>
        )}
        {status === 'ready' && config.servers.length > 0 && (
          <search className="log-filters" aria-label="Filter DNS requests">
            <label className="log-search">
              <Search size={14} />
              <span className="sr-only">Search DNS requests</span>
              <input
                type="search"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                placeholder="Search loaded logs…"
              />
            </label>
            <label className="filter-control">
              <span>Server</span>
              <select value={serverFilter} onChange={(event) => setServerFilter(event.target.value)}>
                <option value="all">All servers</option>
                {enabledServers.map((server) => (
                  <option key={server.id} value={server.id}>
                    {server.name || server.id}
                  </option>
                ))}
              </select>
            </label>
            <label className="filter-control">
              <span>Result</span>
              <select value={resultFilter} onChange={(event) => setResultFilter(event.target.value)}>
                <option value="all">All results</option>
                <option value="allowed">Allowed</option>
                <option value="blocked">Blocked</option>
                <option value="cached">Cached</option>
                <option value="rewritten">Rewritten</option>
                <option value="error">Error</option>
                <option value="processed">Processed</option>
              </select>
            </label>
            <label className="filter-control">
              <span>Type</span>
              <select value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}>
                <option value="all">All types</option>
                {queryTypes.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button button-quiet"
              aria-expanded={advancedFiltersOpen}
              aria-controls="query-log-advanced-filters"
              onClick={() => setAdvancedFiltersOpen((open) => !open)}
            >
              <ListFilter size={13} /> Advanced{dateRange ? ' · Date range active' : ''}
            </button>
            {activeFilters && (
              <button type="button" className="clear-filters" onClick={clearFilters}>
                <X size={13} /> Clear
              </button>
            )}
            {advancedFiltersOpen && (
              <form
                id="query-log-advanced-filters"
                className="advanced-log-filters"
                aria-label="Filter DNS requests by date"
                onSubmit={(event) => {
                  event.preventDefault()
                  try {
                    changeDateRange(queryLogDateRange(dateFrom, dateThrough))
                    setDateError('')
                  } catch (error) {
                    setDateError(error instanceof Error ? error.message : 'Enter a valid date range.')
                  }
                }}
              >
                <fieldset className="date-filter-presets" aria-label="Quick date ranges">
                  {quickDateRanges.map(({ days, from, through, range }) => (
                    <button
                      key={days}
                      type="button"
                      className="button button-outline"
                      aria-pressed={
                        dateFrom === from &&
                        dateThrough === through &&
                        dateRange?.start === range?.start &&
                        dateRange?.end === range?.end
                      }
                      onClick={() => {
                        setDateFrom(from)
                        setDateThrough(through)
                        setDateError('')
                        changeDateRange(range)
                      }}
                    >
                      Last {days} days
                    </button>
                  ))}
                </fieldset>
                <DatePicker
                  label="From date"
                  value={dateFrom}
                  describedBy="query-log-date-help"
                  onChange={(value) => {
                    setDateFrom(value)
                    setDateError('')
                  }}
                />
                <DatePicker
                  label="Through date"
                  value={dateThrough}
                  describedBy="query-log-date-help"
                  onChange={(value) => {
                    setDateThrough(value)
                    setDateError('')
                  }}
                />
                <button type="submit" className="button button-outline">
                  Apply dates
                </button>
                <span id="query-log-date-help" className="date-filter-help">
                  Dates include the full day in your local time zone. Leave either date blank for an open range. Quick
                  ranges include today. Searches all retained records; other filters apply to loaded records.
                </span>
                {dateError && (
                  <span className="date-filter-error" role="alert">
                    {dateError}
                  </span>
                )}
              </form>
            )}
          </search>
        )}
        <QueryLogConfigState
          status={status}
          error={error}
          serverCount={config.servers.length}
          onOpenSettings={onOpenSettings}
        />
        {status === 'loading' && <QueryLogSkeleton />}
        {status === 'ready' && config.servers.length > 0 && (
          <>
            <ul className="source-status-list" aria-label="Server connection status">
              {enabledServers.map((server) => {
                const source = sources.find((item) => item.id === server.id)
                const title = checkedStatusTitle(source?.error, lastUpdated, source?.checkedAt)
                return (
                  <li className={`source-status ${querySourceClass(source?.status)}`} key={server.id} title={title}>
                    <i />
                    {server.name || server.id}
                    {querySourceLabel(source?.status)}
                  </li>
                )
              })}
            </ul>
            {fetchError && (
              <div className="query-log-error">
                <AlertCircle size={14} />
                {fetchError}
              </div>
            )}
            {queryLogResults}
            <div className="table-footer">
              <span>
                {sources.filter((source) => source.status === 'offline').length
                  ? 'Some servers are offline; cached records remain available.'
                  : `SQLite retains records for ${config.query_log_retention_days} days; all retained records are available.`}
              </span>
              <span>
                {lastUpdated
                  ? `Last checked ${lastUpdated.toLocaleTimeString()}`
                  : fetchError || 'Connecting to enabled servers…'}
              </span>
            </div>
          </>
        )}
      </section>
      {(rowMenu || detailsRow || copyNotice) &&
        createPortal(
          <>
            {rowMenu && rowMenuAvailable && (
              <div
                className="query-row-context-menu"
                role="menu"
                aria-label={`Actions for ${menuDomain}`}
                style={{ left: rowMenu.x, top: rowMenu.y }}
              >
                <button type="button" role="menuitem" onClick={() => void copyQueryValue(menuDomain, 'Domain')}>
                  Copy domain
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!menuClient}
                  onClick={() => void copyQueryValue(menuClient, 'Client address')}
                >
                  Copy client address
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void copyQueryValue(rowMenu.source.name, 'Server name')}
                >
                  Copy server name
                </button>
                <button type="button" role="menuitem" onClick={() => void copyQueryValue(menuRowJson, 'Row JSON')}>
                  Copy full row as JSON
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDetailsRow({ entry: rowMenu.entry, source: rowMenu.source })
                    setRowMenu(null)
                  }}
                >
                  View row details
                </button>
              </div>
            )}
            {detailsRow && detailsRowAvailable && (
              <dialog
                ref={detailsDialogRef}
                className="row-details-backdrop"
                aria-labelledby="row-details-title"
                onClose={() => setDetailsRow(null)}
              >
                <section className="row-details-dialog">
                  <header>
                    <div>
                      <span className="section-kicker">QUERY RECORD</span>
                      <h2 id="row-details-title">
                        {typeof queryRecord(detailsRow.entry.question).name === 'string'
                          ? String(queryRecord(detailsRow.entry.question).name)
                          : 'Request details'}
                      </h2>
                      <p>From {detailsRow.source.name}</p>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="Close row details"
                      onClick={() => setDetailsRow(null)}
                    >
                      <X size={17} />
                    </button>
                  </header>
                  <div className="row-details-actions">
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => void copyQueryValue(queryDomain(detailsRow.entry), 'Domain')}
                    >
                      Copy domain
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      disabled={typeof detailsRow.entry.client !== 'string' || !detailsRow.entry.client}
                      onClick={() => {
                        const client = detailsRow.entry.client
                        if (typeof client === 'string') void copyQueryValue(client, 'Client address')
                      }}
                    >
                      Copy client
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => void copyQueryValue(detailsRow.source.name, 'Server name')}
                    >
                      Copy server
                    </button>
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() =>
                        void copyQueryValue(
                          JSON.stringify(
                            {
                              server: { id: detailsRow.source.id, name: detailsRow.source.name },
                              query: detailsRow.entry,
                            },
                            null,
                            2,
                          ),
                          'Row JSON',
                        )
                      }
                    >
                      Copy JSON
                    </button>
                  </div>
                  <pre>{JSON.stringify(detailsRow.entry, null, 2)}</pre>
                </section>
              </dialog>
            )}
            {copyNotice && (
              <div className="copy-notice" role="status" aria-live="polite">
                {copyNotice}
              </div>
            )}
          </>,
          document.body,
        )}
    </>
  )
}

export { mergeQueryLogEntries } from '../models/queryLogFeed'

async function copyTextToClipboard(value: string): Promise<void> {
  if (!navigator.clipboard?.writeText) throw new Error('Clipboard access is unavailable')
  await navigator.clipboard.writeText(value)
}
