export type AdGuardServerConfig = {
  id: string
  name: string
  url: string
  username: string
  password: string
  password_configured?: boolean
  clear_password?: boolean
  enabled: boolean
}

export type AppConfig = {
  schema_version: 1
  servers: AdGuardServerConfig[]
  query_log_retention_days: number
}

export type ConfigStatus = 'loading' | 'ready' | 'error' | 'needs-token'

export type DataControllerOptions = {
  config: AppConfig
  status: ConfigStatus
  hasManagerSession: boolean
}

export type DataPageProps = DataControllerOptions & {
  error: string
  onOpenSettings: () => void
}

export function newServer(): AdGuardServerConfig {
  const randomBytes = new Uint8Array(6)
  window.crypto.getRandomValues(randomBytes)
  const idSuffix = Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return {
    id: `server-${idSuffix}`,
    name: '',
    url: '',
    username: '',
    password: '',
    enabled: true,
  }
}

export const emptyConfig: AppConfig = {
  schema_version: 1,
  servers: [],
  query_log_retention_days: 30,
}

export function exportConfigJson(config: AppConfig): string {
  return `${JSON.stringify({
    schema_version: config.schema_version,
    query_log_retention_days: config.query_log_retention_days,
    servers: config.servers.map(({ id, name, url, username, enabled }) => ({ id, name, url, username, enabled })),
  }, null, 2)}\n`
}
