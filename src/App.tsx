import { useEffect, useRef, useState } from 'react'
import type { ReactNode, SubmitEvent } from 'react'
import { Command, Gauge, Menu, Monitor, Moon, PanelLeft, Server, Settings, Sun, X } from 'lucide-react'
import { PerformanceHelp } from './components/PerformanceHelp'
import { PerformanceMetricsContext, usePerformanceMetricsController } from './controllers/usePerformanceMetrics'
import type { AppConfig, AdGuardServerConfig, ConfigStatus } from './models/config'
import { useManagerController } from './controllers/useManagerController'
import { appVersion } from './models/version'
import { SettingsPage } from './pages/SettingsPage'
import { ServerDashboard } from './pages/ServerDashboard'
import { QueryLogPage } from './pages/QueryLogPage'

type Theme = 'light' | 'dark' | 'system'
type Page = 'logs' | 'servers' | 'settings'
const themeKey = 'snsnmp-theme'
const sidebarStateKey = 'snsnmp-sidebar-collapsed'
const mobileNavigationQuery = '(max-width: 767px)'

function readTheme(): Theme {
  const value = window.localStorage.getItem(themeKey)
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system'
}

function readSidebarState(): boolean {
  try {
    const stored = window.localStorage.getItem(sidebarStateKey)
    if (stored !== null) return stored === 'true'
  } catch {
    // Fall back to the legacy cookie if browser storage is unavailable.
  }
  return document.cookie.split(';').some((cookie) => cookie.trim() === 'sidebar_state=true')
}

function initialPage(location: Pick<Location, 'hash'> = window.location): Page {
  if (location.hash === '#servers') return 'servers'
  if (location.hash === '#settings') return 'settings'
  return 'logs'
}

function getThemeLabel(theme: Theme): string {
  if (theme === 'system') return 'System theme'
  if (theme === 'dark') return 'Dark theme'
  return 'Light theme'
}

function getThemeIcon(theme: Theme) {
  if (theme === 'system') return Monitor
  if (theme === 'dark') return Moon
  return Sun
}

function nextTheme(theme: Theme): Theme {
  if (theme === 'system') return 'dark'
  return theme === 'dark' ? 'light' : 'dark'
}

function pageTitle(page: Page): string {
  if (page === 'settings') return 'Settings'
  if (page === 'servers') return 'DNS servers'
  return 'Query log'
}

type PageContentProps = {
  page: Page
  config: AppConfig
  savedConfig: AppConfig | null
  status: ConfigStatus
  error: string
  saveMessage: string
  saving: boolean
  managerToken: string
  hasManagerSession: boolean
  connecting: boolean
  canPrune: boolean
  pruningLogs: boolean
  pruneMessage: string
  onManagerTokenChange: (value: string) => void
  onConnect: () => void
  onDisconnect: () => void
  onRetentionChange: (days: number) => void
  onPrune: () => void
  onAdd: () => void
  onUpdate: (index: number, update: Partial<AdGuardServerConfig>) => void
  onRemove: (index: number) => void
  onImport: (source: string) => void
  onSave: (event: SubmitEvent<HTMLFormElement>) => void
  onOpenSettings: () => void
}

function PageContent(props: Readonly<PageContentProps>) {
  if (props.page === 'settings') return <SettingsPage {...props} />
  if (props.page === 'servers')
    return (
      <ServerDashboard
        config={props.config}
        status={props.status}
        error={props.error}
        hasManagerSession={props.hasManagerSession}
        onOpenSettings={props.onOpenSettings}
      />
    )
  return (
    <QueryLogPage
      config={props.config}
      status={props.status}
      error={props.error}
      hasManagerSession={props.hasManagerSession}
      onOpenSettings={props.onOpenSettings}
    />
  )
}

function NavigationSidebar({
  isMobile,
  open,
  collapsed,
  onClose,
  children,
}: Readonly<{
  isMobile: boolean
  open: boolean
  collapsed: boolean
  onClose: () => void
  children: ReactNode
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!isMobile || !open) return
    const dialog = dialogRef.current
    if (!dialog) return
    const previousFocus = document.activeElement
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    dialog.showModal()
    dialog.querySelector<HTMLButtonElement>('.sidebar-close')?.focus()
    return () => {
      dialog.close()
      document.body.style.overflow = previousOverflow
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [isMobile, open])

  const sidebar = (
    <aside
      id="main-navigation"
      className={`sidebar ${collapsed ? 'sidebar-collapsed' : ''} ${open ? 'sidebar-mobile-open' : ''}`}
      aria-label="Main navigation"
    >
      {children}
    </aside>
  )
  if (!isMobile) return sidebar
  return (
    <dialog
      ref={dialogRef}
      className="navigation-dialog"
      aria-label="Main navigation"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <button type="button" className="sidebar-scrim" aria-label="Close navigation" tabIndex={-1} onClick={onClose} />
      {sidebar}
    </dialog>
  )
}

function App() {
  const [theme, setTheme] = useState<Theme>(readTheme)
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarState)
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [isMobile, setIsMobile] = useState(() => window.matchMedia(mobileNavigationQuery).matches)
  const [page, setPage] = useState<Page>(initialPage)
  const {
    config,
    savedConfig,
    configStatus,
    configError,
    saveMessage,
    saving,
    managerToken,
    hasManagerSession,
    connecting,
    canPrune,
    pruningLogs,
    pruneMessage,
    updateManagerToken,
    connectManager,
    disconnectManager,
    updateQueryLogRetention,
    pruneQueryLogs,
    addServer,
    updateServer,
    removeServer,
    importConfig,
    saveConfig,
    clearSaveMessage,
  } = useManagerController()
  const performanceMetrics = usePerformanceMetricsController({ config, status: configStatus, hasManagerSession })

  const isDark = theme === 'dark' || (theme === 'system' && systemDark)
  const themeLabel = getThemeLabel(theme)
  const ThemeIcon = getThemeIcon(theme)

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark)
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light'
    window.localStorage.setItem(themeKey, theme)
  }, [isDark, theme])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = (event: MediaQueryListEvent) => setSystemDark(event.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem(sidebarStateKey, String(sidebarCollapsed))
    } catch {
      // Keep the sidebar usable if browser storage is unavailable.
    }
  }, [sidebarCollapsed])

  useEffect(() => {
    const media = window.matchMedia(mobileNavigationQuery)
    const update = (event: MediaQueryListEvent) => {
      setIsMobile(event.matches)
      setMobileSidebarOpen(false)
    }
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  const cycleTheme = () => setTheme(nextTheme)
  const navigate = (nextPage: Page) => {
    setPage(nextPage)
    setMobileSidebarOpen(false)
    clearSaveMessage()
    if (page === 'logs' && nextPage === 'logs' && window.location.hash.startsWith('#logs?')) return
    window.history.replaceState(null, '', `#${nextPage}`)
  }

  return (
    <div className="app-shell">
      <NavigationSidebar
        isMobile={isMobile}
        open={mobileSidebarOpen}
        collapsed={sidebarCollapsed}
        onClose={() => setMobileSidebarOpen(false)}
      >
        <div className="brand-row">
          <button type="button" className="brand" onClick={() => navigate('logs')} aria-label="AdGuard Manager home">
            <span className="brand-mark">
              <Command size={17} />
            </span>
            <span className="brand-copy">
              <strong>ADG MANAGER</strong>
              <small>DNS CONTROL PANEL</small>
            </span>
          </button>
          <button
            type="button"
            className="icon-button sidebar-close"
            aria-label="Close navigation"
            onClick={() => setMobileSidebarOpen(false)}
          >
            <X size={17} />
          </button>
        </div>

        <div className="nav-label">PLATFORM</div>
        <nav className="nav-group">
          <button
            type="button"
            className={`nav-item ${page === 'logs' ? 'active' : ''}`}
            onClick={() => navigate('logs')}
            title="Query log"
            aria-current={page === 'logs' ? 'page' : undefined}
          >
            <Gauge size={16} />
            <span>Query log</span>
          </button>
          <button
            type="button"
            className={`nav-item ${page === 'servers' ? 'active' : ''}`}
            onClick={() => navigate('servers')}
            title="DNS servers"
            aria-current={page === 'servers' ? 'page' : undefined}
          >
            <Server size={16} />
            <span>DNS servers</span>
            <span className="nav-count">{config.servers.length}</span>
          </button>
        </nav>

        <div className="sidebar-bottom">
          <div className="nav-label system-label">SYSTEM</div>
          <button
            type="button"
            className={`nav-item ${page === 'settings' ? 'active' : ''}`}
            onClick={() => navigate('settings')}
            title="Settings"
            aria-current={page === 'settings' ? 'page' : undefined}
          >
            <Settings size={16} />
            <span>Settings</span>
          </button>
          <div className="connection">
            <span className="connection-dot connection-idle" />
            <span>{config.servers.length} configured</span>
          </div>
          <div className="user">
            <span className="avatar">AD</span>
            <span className="user-copy">
              <strong>Local workspace</strong>
              <small>Self-hosted</small>
            </span>
            <PerformanceHelp servers={config.servers} samples={performanceMetrics.samples} hasManagerSession={hasManagerSession} />
          </div>
        </div>
      </NavigationSidebar>

      <main className="main-area" inert={isMobile && mobileSidebarOpen}>
        <header className="topbar">
          <div className="topbar-start">
            <button
              type="button"
              className="icon-button sidebar-trigger desktop-trigger"
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            >
              <PanelLeft size={17} />
            </button>
            <button
              type="button"
              className="icon-button sidebar-trigger mobile-trigger"
              aria-label="Open navigation"
              aria-expanded={mobileSidebarOpen}
              aria-controls="main-navigation"
              onClick={() => setMobileSidebarOpen(true)}
            >
              <Menu size={18} />
            </button>
            <div className="breadcrumbs">
              <span>AdGuard Manager</span>
              <span className="crumb-separator">/</span>
              <strong>{pageTitle(page)}</strong>
            </div>
          </div>
          <div className="topbar-right">
            <button
              type="button"
              className="icon-button theme-toggle"
              onClick={cycleTheme}
              aria-label={`Switch theme; current: ${themeLabel}`}
              title={`${themeLabel} · click to change`}
            >
              <ThemeIcon size={16} />
            </button>
            <span className="version-label">{appVersion}</span>
          </div>
        </header>

        <div className={`content ${page === 'logs' ? 'query-log-content' : ''}`}>
          <PerformanceMetricsContext.Provider value={performanceMetrics.reporter}>
            <PageContent
              page={page}
              config={config}
              savedConfig={savedConfig}
              status={configStatus}
              error={configError}
              saveMessage={saveMessage}
              saving={saving}
              managerToken={managerToken}
              hasManagerSession={hasManagerSession}
              connecting={connecting}
              canPrune={canPrune}
              pruningLogs={pruningLogs}
              pruneMessage={pruneMessage}
              onManagerTokenChange={updateManagerToken}
              onConnect={connectManager}
              onDisconnect={disconnectManager}
              onRetentionChange={updateQueryLogRetention}
              onPrune={pruneQueryLogs}
              onAdd={addServer}
              onUpdate={updateServer}
              onRemove={removeServer}
              onImport={importConfig}
              onSave={saveConfig}
              onOpenSettings={() => navigate('settings')}
            />
          </PerformanceMetricsContext.Provider>
        </div>
      </main>
    </div>
  )
}

export {
  clientToggle,
  compareFilteringTargets,
  domainToggle,
  filteringActionTitle,
  mergeQueryLogEntries,
  queryLogEmptyState,
  queryLogFeedState,
  QueryLogPage,
  querySourceClass,
  querySourceLabel,
  rowIndexAtOffset,
} from './pages/QueryLogPage'
export {
  formatMilliseconds,
  formatQueryLatency,
  mostQueriedDomain,
  parseLatencyMilliseconds,
  queryDomainName,
  queryEntryKey,
  queryEntryElapsed,
  queryLatencyMilliseconds,
  queryRecord,
  queryResult,
  queryTimestamp,
  queryUpstream,
  serverColor,
  topQueryValues,
} from './queryLogs'
export { ServerDashboard } from './pages/ServerDashboard'
export { SettingsPage } from './pages/SettingsPage'
export { getThemeLabel, initialPage, nextTheme, readSidebarState, readTheme }
export { readCachedWriteToken } from './models/manager'
export default App
