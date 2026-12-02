import { AlertCircle, Check, ChevronRight, Plus, Save, Server, Trash2 } from 'lucide-react'
import type { ReactNode, SubmitEvent } from 'react'
import { ConfigTransfer } from '../components/ConfigTransfer'
import { LoadingStatus, SettingsFieldSkeleton, SettingsSkeleton } from '../components/LoadingSkeletons'
import type { AdGuardServerConfig, AppConfig, ConfigStatus } from '../models/config'

function renderSaveFeedback(
  hasManagerSession: boolean,
  saveMessage: string,
  error: string,
  status: ConfigStatus,
): ReactNode {
  if (error && status !== 'error')
    return (
      <span className="save-error">
        <AlertCircle size={14} />
        {error}
      </span>
    )
  if (saveMessage)
    return (
      <span className="save-success">
        <Check size={14} />
        {saveMessage}
      </span>
    )
  if (!hasManagerSession) return <span>Connect a manager session to save.</span>
  return (
    <span>
      Configuration file: <code>config.yml</code>
    </span>
  )
}

function renderServerContent(
  status: ConfigStatus,
  error: string,
  config: AppConfig,
  onAdd: () => void,
  onUpdate: (index: number, update: Partial<AdGuardServerConfig>) => void,
  onRemove: (index: number) => void,
): ReactNode {
  if (status === 'loading') return <SettingsSkeleton />
  if (status === 'needs-token')
    return <div className="settings-message">{error || 'Enter the manager token below to load configuration.'}</div>

  const emptyConfigTitle = status === 'error' ? 'Create a replacement configuration' : 'No servers configured'
  return (
    <>
      {status === 'error' && (
        <div className="settings-alert error-alert">
          <AlertCircle size={16} />
          <span>{error} Add the intended server entries below; saving will replace the unreadable config file.</span>
        </div>
      )}
      {config.servers.length === 0 ? (
        <div className="settings-empty">
          <Server size={20} />
          <strong>{emptyConfigTitle}</strong>
          <span>
            Add your first AdGuard Home instance. Its password remains outside <code>config.yml</code>.
          </span>
          <button type="button" className="button button-outline" onClick={onAdd}>
            <Plus size={14} /> Add an instance
          </button>
        </div>
      ) : (
        <div className="server-config-list">
          {config.servers.map((server, index) => (
            <article className="server-config-card" key={server.id}>
              <div className="server-card-heading">
                <div className="server-card-icon">
                  <Server size={16} />
                </div>
                <div className="server-card-title">
                  <h3>{server.name || 'New AdGuard server'}</h3>
                  <code>{server.id}</code>
                </div>
                <label className="enabled-toggle">
                  <input
                    type="checkbox"
                    checked={server.enabled}
                    onChange={(event) => onUpdate(index, { enabled: event.target.checked })}
                  />
                  <span>Enabled</span>
                </label>
                <button
                  type="button"
                  className="icon-button remove-server"
                  aria-label={`Remove ${server.name || 'server'}`}
                  onClick={() => onRemove(index)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              <div className="server-fields">
                <label className="field">
                  <span>
                    Display name <b>*</b>
                  </span>
                  <input
                    required
                    maxLength={80}
                    value={server.name}
                    placeholder="Home DNS"
                    onChange={(event) => onUpdate(index, { name: event.target.value })}
                  />
                </label>
                <label className="field field-wide">
                  <span>
                    Server URL <b>*</b>
                  </span>
                  <input
                    required
                    type="url"
                    value={server.url}
                    placeholder="https://adguard.example.net"
                    onChange={(event) => onUpdate(index, { url: event.target.value })}
                  />
                  <small>
                    Base URL for the AdGuard Home control API. Do not include a username or password in the URL.
                  </small>
                </label>
                <label className="field">
                  <span>Username</span>
                  <input
                    autoComplete="off"
                    value={server.username}
                    placeholder="AdGuard account"
                    onChange={(event) => onUpdate(index, { username: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={server.password}
                    placeholder={
                      server.password_configured
                        ? 'Saved · enter a new password to replace'
                        : 'AdGuard account password'
                    }
                    onChange={(event) => onUpdate(index, { password: event.target.value, clear_password: false })}
                  />
                  <small>
                    {server.password_configured
                      ? 'Leave blank to keep the saved password for this URL.'
                      : 'Saved only in the local config.yml file; it is not returned to the browser after saving.'}
                  </small>
                </label>
                {server.password_configured && (
                  <button
                    type="button"
                    className="button button-quiet clear-password"
                    onClick={() => onUpdate(index, { password: '', clear_password: true })}
                  >
                    Clear saved password
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  )
}

export function SettingsPage({
  config,
  savedConfig,
  status,
  error,
  saveMessage,
  saving,
  managerToken,
  hasManagerSession,
  connecting,
  canPrune,
  pruningLogs,
  pruneMessage,
  onManagerTokenChange,
  onConnect,
  onDisconnect,
  onRetentionChange,
  onPrune,
  onAdd,
  onUpdate,
  onRemove,
  onImport,
  onSave,
}: Readonly<{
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
}>) {
  return (
    <>
      <section className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-line" /> WORKSPACE
          </div>
          <h1>Settings</h1>
          <p>Manage AdGuard Home instances and their connection settings.</p>
        </div>
        <span className="config-file-badge">
          <code>config.yml</code>
          <ChevronRight size={13} /> server configuration
        </span>
      </section>

      <form className="settings-form" onSubmit={onSave}>
        <LoadingStatus loading={status === 'loading'} label="Loading settings…" />
        <section className="settings-section" aria-labelledby="instances-heading">
          <div className="settings-section-heading">
            <div>
              <div className="section-kicker">DNS SOURCES</div>
              <h2 id="instances-heading">AdGuard Home servers</h2>
              <p>
                Each instance is managed independently. Passwords are stored locally in the ignored,
                permission-restricted config.yml file.
              </p>
            </div>
            <button
              type="button"
              className="button button-quiet add-server"
              onClick={onAdd}
              disabled={status === 'loading' || status === 'needs-token'}
            >
              <Plus size={14} /> Add server
            </button>
          </div>

          {renderServerContent(status, error, config, onAdd, onUpdate, onRemove)}
        </section>

        <section className="settings-section" aria-labelledby="retention-heading">
          <div className="settings-section-heading">
            <div>
              <div className="section-kicker">QUERY LOG DATABASE</div>
              <h2 id="retention-heading">Storage and pruning</h2>
              <p>
                Keep all collected DNS records for a chosen period. Older records are removed automatically during
                polling.
              </p>
            </div>
          </div>
          {status === 'loading' ? (
            <SettingsFieldSkeleton label="Loading storage settings…" />
          ) : (
            <div className="server-fields">
              <label className="field">
                <span>Keep records for (days)</span>
                <input
                  type="number"
                  min={1}
                  max={3650}
                  step={1}
                  required
                  value={config.query_log_retention_days}
                  disabled={status === 'needs-token'}
                  onInput={(event) => onRetentionChange(Number(event.currentTarget.value))}
                />
                <small>Between 1 and 3,650 days. Save configuration to apply the new retention period.</small>
              </label>
              <div className="field">
                <span>Prune database now</span>
                <div className="settings-actions">
                  <button
                    type="button"
                    className="button button-outline"
                    onClick={onPrune}
                    disabled={!canPrune}
                  >
                    {pruningLogs ? 'Pruning…' : 'Prune expired records'}
                  </button>
                  <small>
                    Save retention changes before pruning. Only records older than the saved period are removed.
                  </small>
                </div>
              </div>
            </div>
          )}
          {pruneMessage && (
            <div className="save-feedback" role="status" aria-live="polite">
              {pruneMessage}
            </div>
          )}
        </section>

        {hasManagerSession && status !== 'loading' && (
          <ConfigTransfer savedConfig={savedConfig} disabled={saving || pruningLogs} onImport={onImport} />
        )}
        <section className="write-access-card">
          <div>
            <strong>Manager access</strong>
            <p>
              Enter <code>CONFIG_WRITE_TOKEN</code> to create a server-side session. It survives tab closure and expires
              after 60 days. The browser stores only an HttpOnly cookie; use End session to revoke it sooner.
            </p>
          </div>
          {status === 'loading' && !hasManagerSession && !connecting ? (
            <SettingsFieldSkeleton label="Checking manager session…" />
          ) : (
            <div className="field write-token-field">
              {hasManagerSession ? (
                <>
                  <span>Manager session active</span>
                  <button type="button" className="button button-outline" onClick={onDisconnect}>
                    End session
                  </button>
                </>
              ) : (
                <>
                  <label className="field">
                    <span>Manager token</span>
                    <input
                      type="password"
                      autoComplete="off"
                      value={managerToken}
                      onChange={(event) => onManagerTokenChange(event.target.value)}
                      placeholder="Enter the configured manager token"
                    />
                  </label>
                  <button
                    type="button"
                    className="button button-outline"
                    onClick={onConnect}
                    disabled={connecting || status === 'loading' || managerToken.length < 32}
                  >
                    {connecting ? 'Connecting…' : 'Connect'}
                  </button>
                </>
              )}
            </div>
          )}
        </section>
        <div className="settings-save-row">
          <div className="save-feedback" role="status" aria-live="polite">
            {renderSaveFeedback(hasManagerSession, saveMessage, error, status)}
          </div>
          <button
            type="submit"
            className="button button-primary"
            disabled={saving || pruningLogs || status === 'loading' || status === 'needs-token' || !hasManagerSession}
          >
            <Save size={14} />
            {saving ? 'Saving…' : 'Save configuration'}
          </button>
        </div>
      </form>
    </>
  )
}
