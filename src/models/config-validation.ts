import type { AdGuardServerConfig, AppConfig } from './config'
import { emptyConfig } from './config'

const maxQueryLogRetentionDays = 3_650
const envName = /^[A-Za-z_]\w*$/
const serverId = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const maxConfigJsonLength = 128_000
// Allow formatting and UTF-8 overhead in JSON files while keeping browser reads bounded.
export const maxConfigImportSize = 1_000_000

type ReadPasswordEnv = (name: string) => string | undefined

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateConfig(value: unknown, readPasswordEnv?: ReadPasswordEnv): { config?: AppConfig; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(value)) return { errors: ['Configuration must be an object.'] }
  if (value.schema_version !== 1) errors.push('schema_version must be 1.')
  if (!Array.isArray(value.servers)) return { errors: [...errors, 'servers must be a list.'] }
  const retentionDays =
    value.query_log_retention_days === undefined ? emptyConfig.query_log_retention_days : value.query_log_retention_days
  validateRetentionDays(retentionDays, errors)

  const seen = new Set<string>()
  const servers: AdGuardServerConfig[] = []
  value.servers.forEach((item, index) => {
    validateServer(item, index, seen, servers, errors, readPasswordEnv)
  })

  return errors.length
    ? { errors }
    : { config: { schema_version: 1, servers, query_log_retention_days: retentionDays as number }, errors }
}

function validateRetentionDays(value: unknown, errors: string[]): void {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > maxQueryLogRetentionDays) {
    errors.push(`query_log_retention_days must be a whole number between 1 and ${maxQueryLogRetentionDays}.`)
  }
}

function validateServer(
  item: unknown,
  index: number,
  seen: Set<string>,
  servers: AdGuardServerConfig[],
  errors: string[],
  readPasswordEnv?: ReadPasswordEnv,
): void {
  const prefix = `servers[${index}]`
  if (!isRecord(item)) {
    errors.push(`${prefix} must be an object.`)
    return
  }

  const { id, name, url, username, password, password_env, clear_password, enabled } = item
  validateServerIdentity(id, prefix, seen, errors)
  validateServerName(name, prefix, errors)
  validateServerUrl(url, prefix, errors)
  validateServerCredentials(username, password, password_env, clear_password, prefix, errors)
  if (!readPasswordEnv && (password_env || clear_password === true))
    errors.push(`${prefix}: enter or clear passwords in Settings instead of using password_env or clear_password in an import.`)
  if (typeof enabled !== 'boolean') errors.push(`${prefix}.enabled must be true or false.`)
  if (!isUsableServer(item)) return

  const legacyPassword = typeof password_env === 'string' ? (readPasswordEnv?.(password_env) ?? '') : ''
  servers.push({
    id: item.id,
    name: item.name.trim(),
    url: item.url.endsWith('/') ? item.url.slice(0, -1) : item.url,
    username: item.username,
    password: getConfiguredPassword(clear_password, password, legacyPassword),
    enabled: item.enabled,
  })
}

function validateServerIdentity(id: unknown, prefix: string, seen: Set<string>, errors: string[]): void {
  if (typeof id !== 'string' || !serverId.test(id)) {
    errors.push(`${prefix}.id must be a lowercase slug.`)
  } else if (seen.has(id)) {
    errors.push(`${prefix}.id must be unique.`)
  } else {
    seen.add(id)
  }
}

function validateServerName(name: unknown, prefix: string, errors: string[]): void {
  if (typeof name !== 'string' || !name.trim() || name.length > 80) {
    errors.push(`${prefix}.name is required and must be 80 characters or fewer.`)
  }
}

function validateServerUrl(url: unknown, prefix: string, errors: string[]): void {
  if (typeof url !== 'string') {
    errors.push(`${prefix}.url must be a valid HTTP(S) URL.`)
    return
  }
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash)
      throw new Error('Invalid URL configuration.')
  } catch {
    errors.push(`${prefix}.url must be an HTTP(S) URL without embedded credentials or a fragment.`)
  }
}

function validateServerCredentials(
  username: unknown,
  password: unknown,
  passwordEnv: unknown,
  clearPassword: unknown,
  prefix: string,
  errors: string[],
): void {
  if (typeof username !== 'string') errors.push(`${prefix}.username must be a string.`)
  if (password !== undefined && (typeof password !== 'string' || password.length > 2_048))
    errors.push(`${prefix}.password must be a string of 2,048 characters or fewer.`)
  if (
    passwordEnv !== undefined &&
    (typeof passwordEnv !== 'string' || (passwordEnv !== '' && !envName.test(passwordEnv)))
  )
    errors.push(`${prefix}.password_env must be empty or a valid environment variable name.`)
  if (clearPassword !== undefined && typeof clearPassword !== 'boolean')
    errors.push(`${prefix}.clear_password must be true or false.`)
}

function isUsableServer(
  value: Record<string, unknown>,
): value is Record<string, unknown> & { id: string; name: string; url: string; username: string; enabled: boolean } {
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.url === 'string' &&
    typeof value.username === 'string' &&
    typeof value.enabled === 'boolean'
  )
}

function getConfiguredPassword(clearPassword: unknown, password: unknown, legacyPassword: string): string {
  if (clearPassword === true) return ''
  return typeof password === 'string' ? password : legacyPassword
}
