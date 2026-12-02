import { useEffect, useState } from 'react'
import type { SubmitEvent } from 'react'
import { getError, managerRequestHeaders } from '../api/http'
import { pruneExpiredQueryLogs } from '../api/queryLogs'
import { emptyConfig, newServer } from '../models/config'
import type { AdGuardServerConfig, AppConfig, ConfigStatus } from '../models/config'
import { maxConfigImportSize, maxConfigJsonLength, validateConfig } from '../models/config-validation'
import { clearCachedWriteToken, readCachedWriteToken, readSessionExpiry } from '../models/manager'

class ConfigAuthorizationError extends Error {}

export function useManagerController() {
  const [cachedWriteToken] = useState(readCachedWriteToken)
  const [managerToken, setManagerToken] = useState(cachedWriteToken.token)
  const [hasManagerSession, setHasManagerSession] = useState(false)
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null)
  const [sessionChecked, setSessionChecked] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [config, setConfig] = useState<AppConfig>(emptyConfig)
  const [savedConfig, setSavedConfig] = useState<AppConfig | null>(null)
  const [configStatus, setConfigStatus] = useState<ConfigStatus>('loading')
  const [configError, setConfigError] = useState('')
  const [saveMessage, setSaveMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const [pruningLogs, setPruningLogs] = useState(false)
  const [pruneMessage, setPruneMessage] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    clearCachedWriteToken()
    const restoreSession = async () => {
      try {
        const current = await fetch('/api/session', { cache: 'no-store', signal: controller.signal })
        if (current.ok) {
          const expiresAt = await readSessionExpiry(current)
          clearCachedWriteToken()
          setManagerToken('')
          setHasManagerSession(true)
          setSessionExpiresAt(expiresAt)
          return
        }
        if (current.status !== 401) throw new Error(await getError(current))
        if (cachedWriteToken.token.length >= 32) {
          const response = await fetch('/api/session', {
            method: 'POST',
            cache: 'no-store',
            headers: { ...managerRequestHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: cachedWriteToken.token }),
            signal: controller.signal,
          })
          if (!response.ok) {
            clearCachedWriteToken()
            setConfigError(await getError(response))
            setConfigStatus('needs-token')
            return
          }
          const expiresAt = await readSessionExpiry(response)
          clearCachedWriteToken()
          setManagerToken('')
          setHasManagerSession(true)
          setSessionExpiresAt(expiresAt)
          return
        }
        setConfigStatus('needs-token')
      } catch (error) {
        if (controller.signal.aborted) return
        setConfigError(error instanceof Error ? error.message : 'Could not verify manager session.')
        setConfigStatus('error')
      } finally {
        if (!controller.signal.aborted) setSessionChecked(true)
      }
    }
    void restoreSession()
    return () => controller.abort()
  }, [cachedWriteToken.token])

  useEffect(() => {
    if (!hasManagerSession || sessionExpiresAt === null) return
    const expireSession = () => {
      setHasManagerSession(false)
      setSessionExpiresAt(null)
      setConfig(emptyConfig)
      setConfigError('Manager session expired. Connect again to continue.')
      setConfigStatus('needs-token')
    }
    let timeout: number
    const checkExpiry = () => {
      const remaining = sessionExpiresAt - Date.now()
      if (remaining <= 0) {
        expireSession()
        return
      }
      // Browser timers cannot exceed a signed 32-bit millisecond delay.
      timeout = window.setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647))
    }
    checkExpiry()
    return () => window.clearTimeout(timeout)
  }, [hasManagerSession, sessionExpiresAt])

  useEffect(() => {
    const controller = new AbortController()
    if (!sessionChecked) return () => controller.abort()
    if (!hasManagerSession) {
      setConfig(emptyConfig)
      setSavedConfig(null)
      setConfigStatus('needs-token')
      return () => controller.abort()
    }
    setConfigError('')
    setConfigStatus('loading')
    const timeout = window.setTimeout(() => {
      fetch('/api/config', { signal: controller.signal, cache: 'no-store' })
        .then(async (response) => {
          if (response.status === 401) throw new ConfigAuthorizationError(await getError(response))
          if (!response.ok) throw new Error(await getError(response))
          return response.json() as Promise<AppConfig>
        })
        .then((nextConfig) => {
          setConfig(nextConfig)
          setSavedConfig(nextConfig)
          setConfigStatus('ready')
        })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return
          setConfigError(error instanceof Error ? error.message : 'Could not load config.yml.')
          if (error instanceof ConfigAuthorizationError) {
            setHasManagerSession(false)
            setSessionExpiresAt(null)
            setConfigStatus('needs-token')
          } else {
            setConfigStatus('error')
          }
        })
    }, 250)
    return () => {
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [hasManagerSession, sessionChecked])

  const updateManagerToken = (token: string) => {
    setManagerToken(token)
    if (configError) setConfigError('')
  }
  const connectManager = async () => {
    if (managerToken.length < 32) {
      setConfigError('Manager token must contain at least 32 characters.')
      return
    }
    setConnecting(true)
    setConfigError('')
    setConfigStatus('loading')
    try {
      const response = await fetch('/api/session', {
        method: 'POST',
        cache: 'no-store',
        headers: { ...managerRequestHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: managerToken }),
      })
      if (!response.ok) throw new Error(await getError(response))
      const expiresAt = await readSessionExpiry(response)
      clearCachedWriteToken()
      setManagerToken('')
      setConfig(emptyConfig)
      setSessionExpiresAt(expiresAt)
      setHasManagerSession(true)
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : 'Could not create manager session.')
      setConfigStatus('needs-token')
    } finally {
      setConnecting(false)
    }
  }
  const disconnectManager = async () => {
    try {
      const response = await fetch('/api/session', {
        method: 'DELETE',
        cache: 'no-store',
        headers: managerRequestHeaders,
      })
      if (!response.ok) throw new Error(await getError(response))
      setHasManagerSession(false)
      setSessionExpiresAt(null)
      setManagerToken('')
      setConfig(emptyConfig)
      setConfigError('')
      setConfigStatus('needs-token')
      clearCachedWriteToken()
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : 'Could not end manager session.')
    }
  }
  const updateServer = (index: number, update: Partial<AdGuardServerConfig>) => {
    setConfig((current) => ({
      ...current,
      servers: current.servers.map((server, serverIndex) =>
        serverIndex === index ? withSavedPasswordStatus({ ...server, ...update }, savedConfig) : server,
      ),
    }))
    setSaveMessage('')
  }
  const addServer = () => {
    setConfig((current) => ({ ...current, servers: [...current.servers, newServer()] }))
    setSaveMessage('')
  }
  const removeServer = (index: number) => {
    setConfig((current) => ({ ...current, servers: current.servers.filter((_, serverIndex) => serverIndex !== index) }))
    setSaveMessage('')
  }
  const updateQueryLogRetention = (days: number) => {
    setConfig((current) => ({ ...current, query_log_retention_days: days }))
    setSaveMessage('')
    setPruneMessage('')
  }
  const importConfig = (source: string) => {
    if (!hasManagerSession || configStatus === 'loading' || saving || pruningLogs)
      throw new Error('Configuration import is unavailable right now.')
    if (source.length > maxConfigImportSize) throw new Error('Configuration JSON is too large.')
    let value: unknown
    try {
      value = JSON.parse(source.replace(/^\uFEFF/, ''))
    } catch {
      throw new Error('Enter a valid JSON configuration.')
    }
    const { config: importedConfig, errors } = validateConfig(value)
    if (!importedConfig) throw new Error(errors.join(' '))
    const draft = {
      ...importedConfig,
      servers: importedConfig.servers.map((server) => withSavedPasswordStatus(server, savedConfig)),
    }
    if (JSON.stringify(draft).length > maxConfigJsonLength) throw new Error('Configuration JSON is too large to save.')
    setConfig(draft)
    if (configStatus === 'ready') setConfigError('')
    setSaveMessage('')
    setPruneMessage('')
  }

  const canPrune =
    hasManagerSession &&
    configStatus === 'ready' &&
    config.query_log_retention_days === savedConfig?.query_log_retention_days &&
    !saving &&
    !pruningLogs

  const pruneQueryLogs = async () => {
    if (!canPrune) return
    setPruningLogs(true)
    setPruneMessage('Counting expired records…')
    try {
      const result = await pruneExpiredQueryLogs((percent) => {
        if (percent > 0) setPruneMessage(`Pruning expired records: ${percent}%`)
      })
      setPruneMessage(`Pruned ${result.deleted.toLocaleString()} records older than ${result.retention_days} days.`)
    } catch (error) {
      setPruneMessage(error instanceof Error ? error.message : 'Could not prune the query log database.')
    } finally {
      setPruningLogs(false)
    }
  }
  const saveConfig = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving || pruningLogs) return
    setSaving(true)
    setConfigError('')
    setSaveMessage('')
    try {
      const response = await fetch('/api/config', {
        method: 'PUT',
        headers: { ...managerRequestHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      })
      if (!response.ok) throw new Error(await getError(response))
      const nextConfig = (await response.json()) as AppConfig
      setConfig(nextConfig)
      setSavedConfig(nextConfig)
      setSaveMessage('Configuration saved to config.yml.')
      setConfigStatus('ready')
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : 'Could not save config.yml.')
    } finally {
      setSaving(false)
    }
  }

  return {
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
    clearSaveMessage: () => setSaveMessage(''),
  }
}

function withSavedPasswordStatus(server: AdGuardServerConfig, savedConfig: AppConfig | null): AdGuardServerConfig {
  const saved = savedConfig?.servers.find(({ id }) => server.id === id)
  return saved?.password_configured && saved.url === server.url.replace(/\/$/, '')
    ? { ...server, password_configured: true }
    : { ...server, password_configured: undefined }
}
