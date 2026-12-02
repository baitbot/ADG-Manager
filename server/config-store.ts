import { chmod, mkdir, rename } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { parse, stringify } from 'yaml'
import { emptyConfig } from '../src/models/config'
import type { AdGuardServerConfig, AppConfig } from '../src/config'
import { validateConfig } from './config-validation'
import { logger } from '../logger'

export async function readConfig(configPath: string): Promise<AppConfig> {
  try {
    const source = await Bun.file(configPath).text()
    const parsed: unknown = parse(source)
    const result = validateConfig(parsed)
    if (!result.config) throw new Error(result.errors.join(' '))
    return result.config
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      logger.debug('config_file_missing_using_defaults', { file: basename(configPath) })
      return { ...emptyConfig, servers: [] }
    }
    throw error
  }
}

export function publicConfig(config: AppConfig): AppConfig {
  return {
    ...config,
    servers: config.servers.map((server) => ({
      ...server,
      password: '',
      password_configured: Boolean(server.password),
    })),
  }
}

export async function saveConfig(configPath: string, config: AppConfig): Promise<void> {
  await mkdir(dirname(configPath), { recursive: true })
  const temporaryPath = `${configPath}.tmp`
  await Bun.write(temporaryPath, stringify(config), { mode: 0o600 })
  await chmod(temporaryPath, 0o600)
  await rename(temporaryPath, configPath)
}

export async function existingConfigServers(configPath: string): Promise<AdGuardServerConfig[]> {
  try {
    return (await readConfig(configPath)).servers
  } catch {
    // Allow the Settings page to replace an unreadable local configuration.
    return []
  }
}

export function preservePasswords(config: AppConfig, existing: AdGuardServerConfig[], value: unknown): AppConfig {
  const stored = new Map(existing.map((server) => [server.id, server]))
  const requestedClears = requestedPasswordClears(value)
  const servers = config.servers.map((server) => {
    const previous = stored.get(server.id)
    const savedPassword = previous && previous.url === server.url ? previous.password : ''
    return { ...server, password: requestedClears.has(server.id) ? '' : server.password || savedPassword }
  })
  return { ...config, servers }
}

function requestedPasswordClears(value: unknown): Set<string> {
  if (!isRecord(value) || !Array.isArray(value.servers)) return new Set()
  return new Set(
    value.servers
      .filter((server): server is Record<string, unknown> => isRecord(server) && server.clear_password === true)
      .map((server) => server.id)
      .filter((id): id is string => typeof id === 'string'),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
