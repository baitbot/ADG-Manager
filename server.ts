import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { basename, resolve, sep } from 'node:path'
import { adGuardRequest } from './server/adguard-client'
import { validateConfig } from './server/config-validation'
import { existingConfigServers, preservePasswords, publicConfig, readConfig, saveConfig } from './server/config-store'
import { QueryLogStore } from './server/query-log-store'
import { QueryLogCollector } from './server/query-log-collector'
import { ManagerSessionStore, managerSessionTtlMs } from './server/session-store'
import type { QueryLogCursor, StoredQueryLogPage } from './server/query-log-store'
import type { AdGuardServerConfig } from './src/config'
import { maxConfigJsonLength } from './src/models/config-validation'
import type { QueryLogDateRange } from './src/queryLogs'
import { parseQueryLogMatch, queryLogDayMilliseconds } from './src/models/queryLogs'
import type { QueryLogMatch, QueryLogPruneEvent, QueryLogPruneResult } from './src/models/queryLogs'
import type { DashboardEvent } from './src/models/dashboard'
import { logger } from './logger'

const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.API_PORT ?? 3001)
const configPath = resolve(process.env.CONFIG_FILE ?? './config.yml')
const queryLogDbPath = resolve(process.env.QUERY_LOG_DB_FILE ?? './query-logs.sqlite')
const sessionDbPath = resolve(process.env.SESSION_DB_FILE ?? './manager-sessions.sqlite')
const configWriteToken = process.env.CONFIG_WRITE_TOKEN ?? ''
const configWriteTokenHash = createHash('sha256').update(configWriteToken).digest()
const configWriteTokenVersion = configWriteTokenHash.toString('hex')
const secureSessionCookie = shouldUseSecureSessionCookie(process.env.NODE_ENV)
process.umask(0o077)
const queryLogStore = await QueryLogStore.open(queryLogDbPath)
const queryLogCollector = new QueryLogCollector(queryLogStore)
const managerSessionStore = await ManagerSessionStore.open(sessionDbPath)
const managerSessionCookie = 'adg-manager-session'
// Custom header forces browser cross-origin fetches through a CORS preflight.
const managerRequestHeader = 'X-Manager-Request'
const managerSessionMaxAgeSeconds = managerSessionTtlMs / 1_000
const queryLogConfigRefreshIntervalMs = 15_000
let configRevision = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shouldUseSecureSessionCookie(nodeEnv: string | undefined): boolean {
  return nodeEnv !== 'development'
}

function json(data: unknown, status = 200, responseHeaders?: HeadersInit) {
  const headers = new Headers(responseHeaders)
  headers.set('Cache-Control', 'no-store')
  return Response.json(data, { status, headers })
}

function errorMetadata(error: unknown) {
  if (!(error instanceof Error)) return { error_type: typeof error }
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined
  return { error_name: error.name, ...(code ? { error_code: code } : {}) }
}

function isValidConfigWriteToken(provided: string): boolean {
  if (!configWriteToken || configWriteToken.length < 32 || !provided) return false
  const providedHash = createHash('sha256').update(provided).digest()
  return timingSafeEqual(configWriteTokenHash, providedHash)
}

function hasValidWriteToken(request: Request): boolean {
  const authorization = request.headers.get('Authorization') ?? ''
  const provided = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
  return isValidConfigWriteToken(provided)
}

function requestSessionId(request: Request): string | null {
  const cookies = request.headers.get('Cookie')?.split(';') ?? []
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=')
    if (separator < 0 || cookie.slice(0, separator).trim() !== managerSessionCookie) continue
    return cookie.slice(separator + 1).trim()
  }
  return null
}

function hasValidManagerSession(request: Request): boolean {
  const sessionId = requestSessionId(request)
  return sessionId !== null && managerSessionStore.expiresAt(sessionId, configWriteTokenVersion) !== null
}

function managerAuthorizationError(request: Request, requireRequestMarker = false): Response | null {
  if (hasValidWriteToken(request)) return null
  if (!hasValidManagerSession(request)) return json({ error: 'Manager authentication is required.' }, 401)
  if (requireRequestMarker && !hasManagerRequestMarker(request))
    return json({ error: 'A manager request marker is required.' }, 403)
  return null
}

function hasManagerRequestMarker(request: Request): boolean {
  return request.headers.get(managerRequestHeader) === '1'
}

function sessionCookie(sessionId: string, maxAgeSeconds: number): string {
  const secure = secureSessionCookie ? '; Secure' : ''
  return `${managerSessionCookie}=${sessionId}; Path=/api; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${secure}`
}

function loadCachedServerQueryLog(
  serverId: string,
  since: number | undefined,
  limit: number | undefined,
  range?: QueryLogDateRange,
  match?: QueryLogMatch,
): { entries: Record<string, unknown>[]; total: number; paged: boolean; nextCursor?: QueryLogCursor | null } {
  if (match) {
    const pageLimit = since === undefined ? limit : undefined
    const { entries, total, nextCursor } = queryLogStore.loadMatchingQueries(serverId, match, { since, limit: pageLimit }, range)
    return pageLimit === undefined ? { entries, total, paged: false } : { entries, total, paged: true, nextCursor }
  }
  let cachedEntries: Record<string, unknown>[] = []
  let cachedPage: StoredQueryLogPage | undefined
  if (since !== undefined) cachedEntries = queryLogStore.load(serverId, since, range)
  else if (limit !== undefined) cachedPage = queryLogStore.loadPage(serverId, limit, undefined, range)
  else cachedEntries = queryLogStore.load(serverId, undefined, range)
  const total = cachedPage?.total ?? queryLogStore.count(serverId, range)
  return {
    entries: cachedPage?.entries ?? cachedEntries,
    total,
    paged: cachedPage !== undefined,
    ...(cachedPage ? { nextCursor: cachedPage.nextCursor } : {}),
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

async function routeRequest(request: Request, requestId: string): Promise<Response> {
  const url = new URL(request.url)
  const { pathname } = url
  if (pathname === '/api/session') return routeManagerSessionRequest(request)
  if (pathname === '/api/config') return routeConfigRequest(request, requestId)
  if (request.method === 'GET') {
    switch (pathname) {
      case '/api/health':
        return json({ status: 'ok' })
      case '/api/dashboard':
        return dashboardResponse(request, requestId)
      case '/api/dashboard/ranking':
        return dashboardRankingResponse(request, url, requestId)
    }
    if (pathname.startsWith('/api/query-log/')) return queryLogResponse(request, url, requestId)
  }
  if (pathname === '/api/filtering/action' && request.method === 'POST')
    return filteringActionResponse(request, requestId)
  if (pathname === '/api/filtering/status' && request.method === 'POST')
    return filteringStatusResponse(request, requestId)
  if (pathname === '/api/query-log/prune' && request.method === 'POST')
    return pruneQueryLogResponse(request, requestId)
  if (pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404)
  return serveStaticFile(url)
}

function routeManagerSessionRequest(request: Request): Response | Promise<Response> {
  switch (request.method) {
    case 'GET':
      return readManagerSessionResponse(request)
    case 'POST':
      return createManagerSessionResponse(request)
    case 'DELETE':
      return deleteManagerSessionResponse(request)
    default:
      return json({ error: 'Not found.' }, 404)
  }
}

function routeConfigRequest(request: Request, requestId: string): Promise<Response> | Response {
  switch (request.method) {
    case 'GET':
      return readConfigResponse(request, requestId)
    case 'PUT':
      return writeConfigResponse(request, requestId)
    default:
      return json({ error: 'Not found.' }, 404)
  }
}

function readManagerSessionResponse(request: Request): Response {
  const sessionId = requestSessionId(request)
  const expiresAt = sessionId ? managerSessionStore.expiresAt(sessionId, configWriteTokenVersion) : null
  if (expiresAt !== null) return json({ expiresAt })
  return json(
    { error: 'No active manager session.' },
    401,
    sessionId ? { 'Set-Cookie': sessionCookie('', 0) } : undefined,
  )
}

async function createManagerSessionResponse(request: Request): Promise<Response> {
  if (!hasManagerRequestMarker(request)) return json({ error: 'A manager request marker is required.' }, 403)
  let value: unknown
  try {
    const body = await request.text()
    if (body.length > 4_096) return json({ error: 'Session request is too large.' }, 413)
    value = JSON.parse(body) as unknown
  } catch {
    return json({ error: 'Request body must be valid JSON.' }, 400)
  }
  if (!isRecord(value) || typeof value.token !== 'string')
    return json({ error: 'A configuration write token is required.' }, 400)
  if (!isValidConfigWriteToken(value.token)) return json({ error: 'The configuration write token is invalid.' }, 401)

  const session = managerSessionStore.create(configWriteTokenVersion)
  return json({ expiresAt: session.expiresAt }, 200, {
    'Set-Cookie': sessionCookie(session.sessionId, managerSessionMaxAgeSeconds),
  })
}

function deleteManagerSessionResponse(request: Request): Response {
  if (!hasManagerRequestMarker(request)) return json({ error: 'A manager request marker is required.' }, 403)
  const sessionId = requestSessionId(request)
  if (sessionId) managerSessionStore.revoke(sessionId)
  return json({ status: 'signed-out' }, 200, { 'Set-Cookie': sessionCookie('', 0) })
}

type FilteringAction = 'block-domain' | 'allow-domain' | 'unblock-domain' | 'block-client' | 'allow-client'
type DomainFilteringState = 'blocked' | 'allowed' | 'mixed' | 'unknown'

function domainFilteringState(value: unknown): DomainFilteringState {
  if (!isRecord(value) || typeof value.reason !== 'string') return 'unknown'
  switch (value.reason) {
    case 'FilteredBlackList':
    case 'FilteredSafeBrowsing':
    case 'FilteredParental':
    case 'FilteredBlockedService':
      return 'blocked'
    case 'NotFilteredNotFound':
    case 'NotFilteredWhiteList':
    case 'FilteredSafeSearch':
    case 'Rewrite':
    case 'RewriteEtcHosts':
    case 'RewriteRule':
      return 'allowed'
    default:
      return 'unknown'
  }
}

function combinedFilteringState(states: DomainFilteringState[]): DomainFilteringState {
  if (!states.length || states.includes('unknown')) return 'unknown'
  if (states.every((state) => state === 'blocked')) return 'blocked'
  if (states.every((state) => state === 'allowed')) return 'allowed'
  return 'mixed'
}

async function checkServerDomains(server: AdGuardServerConfig, domains: string[]) {
  const states = new Map<string, DomainFilteringState>()
  let next = 0
  let error: string | undefined
  // Bound upstream concurrency and stop scheduling checks when a server is unavailable.
  const checkNextDomain = async (): Promise<void> => {
    if (error) return
    const domain = domains[next++]
    if (!domain) return
    try {
      const value = await adGuardRequest(server, `/control/filtering/check_host?name=${encodeURIComponent(domain)}`)
      states.set(domain, domainFilteringState(value))
    } catch (error_) {
      error = getErrorMessage(error_, 'Could not check server filtering rules.')
      return
    }
    return checkNextDomain()
  }
  await Promise.all(Array.from({ length: Math.min(4, domains.length) }, () => checkNextDomain()))
  return { id: server.id, name: server.name, states, error }
}

async function checkServerClients(server: AdGuardServerConfig, clients: string[]) {
  const states = new Map<string, DomainFilteringState>()
  let error: string | undefined
  if (clients.length) {
    try {
      const parameters = new URLSearchParams(clients.map((client, index) => [`ip${index}`, client]))
      const [value, access] = await Promise.all([
        adGuardRequest(server, `/control/clients/find?${parameters}`),
        readAccessList(server),
      ])
      if (!Array.isArray(value)) throw new Error('AdGuard Home returned an unexpected client response.')
      for (const client of clients) {
        const entry = value.find((item) => isRecord(item) && isRecord(item[client]))
        states.set(client, clientFilteringState(entry?.[client], access, client))
      }
    } catch (error_) {
      error = getErrorMessage(error_, 'Could not check client access rules.')
    }
  }
  return { id: server.id, name: server.name, states, error }
}

function clientFilteringState(info: unknown, access: AccessList, client: string): DomainFilteringState {
  if (!isRecord(info) || typeof info.disallowed !== 'boolean') return 'unknown'
  // Removing a network rule would change access for other clients too.
  if (info.disallowed && info.disallowed_rule && info.disallowed_rule !== client) return 'unknown'
  // The exact-entry action cannot remove access granted by a network or another client identifier.
  if (
    !info.disallowed &&
    access.allowed_clients.length &&
    (!access.allowed_clients.includes(client) || access.allowed_clients.some((item) => item.includes('/')))
  )
    return 'unknown'
  return info.disallowed ? 'blocked' : 'allowed'
}

async function filteringStatusResponse(request: Request, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request, true)
  if (authorizationError) return authorizationError
  let value: unknown
  try {
    value = await request.json()
  } catch {
    return json({ error: 'Request body must be valid JSON.' }, 400)
  }
  if (
    !isRecord(value) ||
    !Array.isArray(value.domains) ||
    value.domains.length > 100 ||
    !value.domains.every((domain) => typeof domain === 'string') ||
    (value.clients !== undefined &&
      (!Array.isArray(value.clients) ||
        value.clients.length > 100 ||
        !value.clients.every((client) => typeof client === 'string')))
  )
    return json({ error: 'Provide up to 100 domains and 100 clients to check.' }, 400)

  const domains = [...new Set(value.domains as string[])]
  const clients = [...new Set((value.clients ?? []) as string[])]
  try {
    const config = await readConfig(configPath)
    const servers = config.servers.filter((server) => server.enabled)
    const validDomains = [...new Set(domains.map(normalizeDomain).filter((domain) => domain !== null))]
    const validClients = [...new Set(clients.map(normalizeClient).filter((client) => client !== null))]
    const [results, clientResults] = await Promise.all([
      Promise.all(servers.map((server) => checkServerDomains(server, validDomains))),
      Promise.all(servers.map((server) => checkServerClients(server, validClients))),
    ])
    return json({
      domains: domains.map((domain) => {
        const normalized = normalizeDomain(domain)
        const checks = results.map((result) => ({
          id: result.id,
          name: result.name,
          state: (normalized && result.states.get(normalized)) || 'unknown',
          ...(result.error ? { error: result.error } : {}),
        }))
        return { domain, state: combinedFilteringState(checks.map((check) => check.state)), servers: checks }
      }),
      clients: clients.map((client) => {
        const normalized = normalizeClient(client)
        const checks = clientResults.map((result) => ({
          id: result.id,
          name: result.name,
          state: (normalized && result.states.get(normalized)) || 'unknown',
          ...(result.error ? { error: result.error } : {}),
        }))
        return { client, state: combinedFilteringState(checks.map((check) => check.state)), servers: checks }
      }),
    })
  } catch (error) {
    logger.error('filtering_status_failed', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Filtering rules could not be checked.' }, 500)
  }
}

async function filteringActionResponse(request: Request, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request, true)
  if (authorizationError) return authorizationError
  let value: unknown
  try {
    value = await request.json()
  } catch {
    return json({ error: 'Request body must be valid JSON.' }, 400)
  }
  if (!isRecord(value) || !isFilteringAction(value.action) || typeof value.value !== 'string')
    return json({ error: 'A valid filtering action and value are required.' }, 400)
  const action = value.action
  const item = action.endsWith('-domain') ? normalizeDomain(value.value) : normalizeClient(value.value)
  if (!item)
    return json(
      { error: action.endsWith('-domain') ? 'A valid domain is required.' : 'A valid client is required.' },
      400,
    )

  try {
    const config = await readConfig(configPath)
    const servers = config.servers.filter((server) => server.enabled)
    if (!servers.length) return json({ error: 'No enabled AdGuard Home servers are configured.' }, 400)
    const domainAction = action.endsWith('-domain')
    const result = domainAction
      ? await synchronizeServers(
          servers,
          (server) => readFilteringRules(server),
          (server, rules) => writeFilteringRules(server, rules),
          (rules) => updateDomainRules(rules, item, action),
        )
      : await synchronizeServers(
          servers,
          (server) => readAccessList(server),
          (server, accessList) => writeAccessList(server, accessList),
          (accessList) => updateClientAccess(accessList, item, action),
        )
    logger.info('filtering_rule_sync_completed', {
      request_id: requestId,
      server_count: servers.length,
      action,
      succeeded_count: result.results.filter((itemResult) => itemResult.success).length,
      rolled_back: result.rolledBack,
    })
    return json({ action, value: item, ...result })
  } catch (error) {
    logger.error('filtering_rule_sync_failed', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Filtering rules could not be synchronized.' }, 500)
  }
}

function isFilteringAction(value: unknown): value is FilteringAction {
  return (
    value === 'block-domain' ||
    value === 'allow-domain' ||
    value === 'unblock-domain' ||
    value === 'block-client' ||
    value === 'allow-client'
  )
}

function normalizeClient(value: string): string | null {
  const client = value.trim()
  return client && client.length <= 255 && !/[\s,]/.test(client) ? client : null
}

function normalizeDomain(value: string): string | null {
  const domain = value.trim().toLowerCase().replace(/\.$/, '')
  if (!domain || domain.length > 253 || domain.includes('://') || /[/*^\s]/.test(domain)) return null
  try {
    const parsed = new URL(`http://${domain}`)
    if (parsed.hostname !== domain || domain.split('.').length < 2) return null
    return domain
  } catch {
    return null
  }
}

type SyncResult = {
  id: string
  name: string
  success: boolean
  error?: string
  rolledBack?: boolean
  rollbackError?: string
}

async function synchronizeServers<T>(
  servers: AdGuardServerConfig[],
  read: (server: AdGuardServerConfig) => Promise<T>,
  write: (server: AdGuardServerConfig, snapshot: T) => Promise<void>,
  update: (snapshot: T) => T,
): Promise<{ rolledBack: boolean; results: SyncResult[] }> {
  const prepared = await Promise.all(
    servers.map(async (server) => {
      try {
        const before = await read(server)
        return { server, before, after: update(before) }
      } catch (error) {
        return { server, error: getErrorMessage(error, 'Could not read server settings.') }
      }
    }),
  )
  if (prepared.some((item) => 'error' in item)) {
    return {
      rolledBack: false,
      results: prepared.map((item) => ({
        id: item.server.id,
        name: item.server.name,
        success: false,
        error: 'error' in item ? item.error : 'No changes applied because another server could not be read.',
      })),
    }
  }

  const snapshots = prepared as Array<{ server: AdGuardServerConfig; before: T; after: T }>
  const applied = await Promise.all(
    snapshots.map(async (item) => {
      try {
        if (JSON.stringify(item.before) !== JSON.stringify(item.after)) await write(item.server, item.after)
        return null
      } catch (error) {
        return getErrorMessage(error, 'Could not update server settings.')
      }
    }),
  )
  if (applied.every((error) => error === null)) {
    return {
      rolledBack: false,
      results: snapshots.map(({ server }) => ({ id: server.id, name: server.name, success: true })),
    }
  }

  const rollbacks = await Promise.all(
    snapshots.map(async ({ server, before }) => {
      try {
        await write(server, before)
        return null
      } catch (error) {
        return getErrorMessage(error, 'Could not restore server settings.')
      }
    }),
  )
  return {
    rolledBack: true,
    results: snapshots.map(({ server }, index) => ({
      id: server.id,
      name: server.name,
      success: false,
      error: applied[index] ?? 'Another server rejected the action.',
      rolledBack: rollbacks[index] === null,
      ...(rollbacks[index] ? { rollbackError: rollbacks[index] } : {}),
    })),
  }
}

async function readFilteringRules(server: AdGuardServerConfig): Promise<string[]> {
  const status: unknown = await adGuardRequest(server, '/control/filtering/status')
  if (
    !isRecord(status) ||
    !Array.isArray(status.user_rules) ||
    !status.user_rules.every((rule) => typeof rule === 'string')
  )
    throw new Error('AdGuard Home returned an unexpected filtering status response.')
  return status.user_rules as string[]
}

async function writeFilteringRules(server: AdGuardServerConfig, rules: string[]): Promise<void> {
  await adGuardRequest(server, '/control/filtering/set_rules', { rules })
}

function updateDomainRules(rules: string[], domain: string, action: FilteringAction): string[] {
  const blockedRule = `||${domain}^`
  const allowedRule = `@@||${domain}^$important`
  if (action === 'unblock-domain') return rules.filter((rule) => rule !== blockedRule)
  const next = rules.filter((rule) => rule !== blockedRule && rule !== allowedRule && rule !== `@@||${domain}^`)
  if (action === 'block-domain') next.push(blockedRule)
  if (action === 'allow-domain') next.push(allowedRule)
  return next
}

type AccessList = Record<string, unknown> & { allowed_clients: string[]; disallowed_clients: string[] }

async function readAccessList(server: AdGuardServerConfig): Promise<AccessList> {
  const value: unknown = await adGuardRequest(server, '/control/access/list')
  if (!isRecord(value)) throw new Error('AdGuard Home returned an unexpected access-list response.')
  const allowed = value.allowed_clients ?? []
  const disallowed = value.disallowed_clients ?? []
  if (!Array.isArray(allowed) || !allowed.every((item) => typeof item === 'string'))
    throw new Error('AdGuard Home returned an unexpected allowed-clients list.')
  if (!Array.isArray(disallowed) || !disallowed.every((item) => typeof item === 'string'))
    throw new Error('AdGuard Home returned an unexpected disallowed-clients list.')
  return { ...value, allowed_clients: allowed, disallowed_clients: disallowed }
}

async function writeAccessList(server: AdGuardServerConfig, value: AccessList): Promise<void> {
  await adGuardRequest(server, '/control/access/set', value)
}

function updateClientAccess(access: AccessList, client: string, action: FilteringAction): AccessList {
  const allow = action === 'allow-client'
  const addTo = allow ? 'allowed_clients' : 'disallowed_clients'
  const removeFrom = allow ? 'disallowed_clients' : 'allowed_clients'
  return {
    ...access,
    // An empty allowlist permits all clients; do not turn it into a restrictive list.
    [addTo]: allow && access.allowed_clients.length === 0 ? [] : [...new Set([...access[addTo], client])],
    [removeFrom]: access[removeFrom].filter((item) => item !== client),
  }
}

async function readConfigResponse(request: Request, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request)
  if (authorizationError) return authorizationError
  try {
    const config = await readConfig(configPath)
    logger.info('config_read_succeeded', { request_id: requestId, server_count: config.servers.length })
    return json(publicConfig(config))
  } catch (error) {
    logger.error('config_read_failed', { request_id: requestId, ...errorMetadata(error) })
    logger.debug('config_read_failure_details', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Configuration could not be read.' }, 500)
  }
}

async function writeConfigResponse(request: Request, requestId: string): Promise<Response> {
  const authorizationError = configWriteAuthorizationError(request, requestId)
  if (authorizationError) return authorizationError

  const value = await readConfigRequestBody(request, requestId)
  if (value instanceof Response) return value
  const result = validateConfig(value)
  if (!result.config) {
    logger.warn('config_validation_rejected', {
      request_id: requestId,
      error_count: result.errors.length,
      errors: result.errors,
    })
    return json({ error: result.errors.join(' ') }, 400)
  }

  try {
    const existingServers = await existingConfigServers(configPath)
    const config = preservePasswords(result.config, existingServers, value)
    await saveConfig(configPath, config)
    configRevision += 1
    queryLogCollector.configure(config)
    queryLogCollector.start()
    logger.info('config_write_succeeded', { request_id: requestId, server_count: config.servers.length })
    return json(publicConfig(config))
  } catch (error) {
    logger.error('config_write_failed', { request_id: requestId, ...errorMetadata(error) })
    logger.debug('config_write_failure_details', {
      request_id: requestId,
      stack: error instanceof Error ? error.stack : undefined,
    })
    return json({ error: 'Configuration could not be saved.' }, 500)
  }
}

function configWriteAuthorizationError(request: Request, requestId: string): Response | null {
  if (!configWriteToken || configWriteToken.length < 32) {
    logger.warn('config_write_rejected', { request_id: requestId, reason: 'write_token_not_configured' })
    return json(
      {
        error: 'Configuration writes are disabled. Set CONFIG_WRITE_TOKEN to a random value of at least 32 characters.',
      },
      503,
    )
  }
  const authorizationError = managerAuthorizationError(request, true)
  if (!authorizationError) return null
  logger.warn('config_write_rejected', { request_id: requestId, reason: 'missing_or_invalid_manager_session' })
  return authorizationError
}

async function readConfigRequestBody(request: Request, requestId: string): Promise<unknown> {
  logger.info('config_write_authorized', { request_id: requestId })
  const body = await request.text()
  if (body.length > maxConfigJsonLength) {
    logger.warn('config_write_rejected', {
      request_id: requestId,
      reason: 'payload_too_large',
      payload_length: body.length,
    })
    return json({ error: 'Configuration is too large.' }, 413)
  }
  try {
    return JSON.parse(body) as unknown
  } catch {
    logger.warn('config_write_rejected', { request_id: requestId, reason: 'invalid_json' })
    return json({ error: 'Request body must be valid JSON.' }, 400)
  }
}

function parseQueryLogDateRange(searchParams: URLSearchParams): QueryLogDateRange | undefined | Response {
  const startValue = searchParams.get('start')
  const endValue = searchParams.get('end')
  const start = startValue === null ? undefined : Number(startValue)
  const end = endValue === null ? undefined : Number(endValue)
  if (
    [startValue, endValue].some((value) => value !== null && value.trim() === '') ||
    [start, end].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0)) ||
    (start !== undefined && end !== undefined && start >= end)
  )
    return json({ error: 'Date bounds must be non-negative timestamps, with start before end.' }, 400)
  return start === undefined && end === undefined ? undefined : { start, end }
}

type QueryLogRequestOptions = {
  since: number | undefined
  range: QueryLogDateRange | undefined
  match: QueryLogMatch | undefined
} & (
  | { limit: number; before: { timestamp: number; key: string } }
  | { limit: number | undefined; before?: undefined }
)

function parseQueryLogRequest(url: URL): QueryLogRequestOptions | Response {
  const { searchParams } = url
  const sinceValue = searchParams.get('since')
  const since = sinceValue === null ? undefined : Number(sinceValue)
  if (since !== undefined && (!Number.isFinite(since) || since < 0))
    return json({ error: 'The query-log cursor must be a non-negative timestamp.' }, 400)

  const limitValue = searchParams.get('limit')
  const limit = limitValue === null ? undefined : Number(limitValue)
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1_000))
    return json({ error: 'The query-log page size must be between 1 and 1000.' }, 400)

  const range = parseQueryLogDateRange(searchParams)
  if (range instanceof Response) return range
  const match = parseQueryLogMatch(searchParams)
  if (!match && ['domain', 'client', 'outcome'].some((key) => searchParams.has(key)))
    return json({ error: 'A domain, client, and allowed or blocked outcome are required.' }, 400)

  const beforeValue = searchParams.get('before')
  const beforeKey = searchParams.get('beforeKey')
  if (beforeValue !== null || beforeKey !== null) {
    const timestamp = Number(beforeValue)
    if (!Number.isFinite(timestamp) || timestamp < 0 || !beforeKey || limit === undefined)
      return json({ error: 'A valid query-log cursor and page size are required.' }, 400)
    return { since, range, match, limit, before: { timestamp, key: beforeKey } }
  }

  return { since, range, match, limit }
}

function pagedQueryLogResponse(
  serverConfig: AdGuardServerConfig,
  limit: number,
  before: { timestamp: number; key: string },
  range: QueryLogDateRange,
  retentionStart: number,
  pollStatus: ReturnType<typeof queryLogCollector.status>,
  match?: QueryLogMatch,
): Response {
  const page = match
    ? queryLogStore.loadMatchingQueries(serverConfig.id, match, { limit, before }, range)
    : queryLogStore.loadPage(serverConfig.id, limit, before, range)
  const checkedAt = pollStatus?.checkedAt ?? new Date(0).toISOString()
  const status = pollStatus?.status ?? 'offline'
  const error = pollStatus?.error ?? 'Waiting for the first background query-log check.'
  return json({
    id: serverConfig.id,
    name: serverConfig.name,
    status,
    ...page,
    checkedAt,
    paged: true,
    retentionStart,
    ...(pollStatus?.timings ? { timings: pollStatus.timings } : {}),
    ...(pollStatus?.error || status === 'offline' ? { error } : {}),
  })
}

async function dashboardResponse(request: Request, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request)
  if (authorizationError) return authorizationError
  try {
    const config = await readConfig(configPath)
    const servers = config.servers.filter((server) => server.enabled)
    const end = Date.now()
    const range = { start: end - queryLogDayMilliseconds, end }
    const statuses = servers.map(({ id, name }) => ({
      id, name,
      ...(queryLogCollector.status(id) ?? { status: 'checking' as const, checkedAt: new Date(0).toISOString() }),
    }))
    const byId = new Map(statuses.map((source) => [source.id, source]))
    const summaries = queryLogStore.dashboardProgress(servers.map((server) => server.id), range)
    const encoder = new TextEncoder()
    let sentStatus = false
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          let event: DashboardEvent
          if (!sentStatus) {
            sentStatus = true
            event = { type: 'status', range, servers: statuses }
          } else {
            // Let status/previous-server chunks flush before the next SQLite scan.
            await Bun.sleep(0)
            if (cancelled || request.signal.aborted) {
              summaries.return(undefined)
              if (!cancelled) controller.close()
              return
            }
            const next = summaries.next()
            if (next.done) {
              controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'complete' })}\n`))
              controller.close()
              return
            }
            const { server, totals } = next.value
            const status = byId.get(server.id)
            if (!status) throw new Error('Dashboard server configuration changed.')
            event = { type: 'server', server: { ...status, metrics: server.metrics }, totals }
          }
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
        } catch (error) {
          summaries.return(undefined)
          logger.error('dashboard_read_failed', { request_id: requestId, ...errorMetadata(error) })
          controller.error(new Error('Cached dashboard statistics could not be read.'))
        }
      },
      cancel() {
        cancelled = true
        summaries.return(undefined)
      },
    })
    return new Response(body, { headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    } })
  } catch (error) {
    logger.error('dashboard_read_failed', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Cached dashboard statistics could not be read.' }, 500)
  }
}

async function dashboardRankingResponse(request: Request, url: URL, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request)
  if (authorizationError) return authorizationError
  const { searchParams } = url
  const range = parseQueryLogDateRange(searchParams)
  if (range instanceof Response) return range
  const { start, end } = range ?? {}
  const kind = searchParams.get('kind')
  const outcome = searchParams.get('outcome')
  const value = searchParams.get('value')
  const serverIds = new Set(searchParams.getAll('server'))
  if (
    start === undefined || end === undefined || end - start > queryLogDayMilliseconds ||
    (kind !== 'domain' && kind !== 'client') ||
    (outcome !== 'allowed' && outcome !== 'blocked') ||
    !value?.trim() || (kind === 'client' && !isIP(value)) || !serverIds.size
  )
    return json({ error: 'A valid ranking target, server scope, and 24-hour date range are required.' }, 400)

  try {
    const config = await readConfig(configPath)
    const servers = config.servers.filter(({ id, enabled }) => enabled && serverIds.has(id))
    if (servers.length !== serverIds.size) return json({ error: 'The ranked servers are no longer available.' }, 404)
    return json({
      requests: queryLogStore.dashboardRankingRequests(servers, { start, end }, { kind, outcome, value }),
    })
  } catch (error) {
    logger.error('dashboard_ranking_read_failed', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Cached ranking details could not be read.' }, 500)
  }
}

async function queryLogResponse(request: Request, url: URL, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request)
  if (authorizationError) return authorizationError
  try {
    const config = await readConfig(configPath)
    const serverId = decodeURIComponent(url.pathname.slice('/api/query-log/'.length))
    const serverConfig = config.servers.find((server) => server.id === serverId && server.enabled)
    if (!serverConfig) return json({ error: 'Enabled server not found.' }, 404)
    const options = parseQueryLogRequest(url)
    if (options instanceof Response) return options
    const retentionStart = Date.now() - config.query_log_retention_days * queryLogDayMilliseconds
    const range = { ...options.range, start: Math.max(options.range?.start ?? 0, retentionStart) }
    const pollStatus = queryLogCollector.status(serverId)
    const checkedAt = pollStatus?.checkedAt ?? new Date(0).toISOString()
    const status = pollStatus?.status ?? 'offline'
    const error = pollStatus?.error ?? 'Waiting for the first background query-log check.'
    if (options.before)
      return pagedQueryLogResponse(serverConfig, options.limit, options.before, range, retentionStart, pollStatus, options.match)
    const cached = loadCachedServerQueryLog(serverId, options.since, options.limit, range, options.match)
    const { paged, ...cachedResult } = cached
    return json({
      id: serverConfig.id,
      name: serverConfig.name,
      status,
      ...cachedResult,
      checkedAt,
      retentionStart,
      ...(pollStatus?.timings ? { timings: pollStatus.timings } : {}),
      ...(options.since !== undefined ? { incremental: true } : {}),
      ...(options.since === undefined && paged ? { paged: true } : {}),
      ...(pollStatus?.error || status === 'offline' ? { error } : {}),
    })
  } catch (error) {
    logger.error('query_log_fetch_failed', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Cached query logs could not be read.' }, 500)
  }
}

async function refreshQueryLogCollectionConfig(): Promise<void> {
  const revision = configRevision
  try {
    const config = await readConfig(configPath)
    if (revision !== configRevision) return
    queryLogCollector.configure(config)
    queryLogCollector.start()
  } catch (error) {
    logger.error('background_query_log_config_refresh_failed', errorMetadata(error))
  }
}

async function pruneQueryLogResponse(request: Request, requestId: string): Promise<Response> {
  const authorizationError = managerAuthorizationError(request, true)
  if (authorizationError) return authorizationError
  try {
    const config = await readConfig(configPath)
    if (queryLogStore.pruning) return json({ error: 'Query log pruning is already running.' }, 409)
    server.timeout(request, 0)
    const retentionDays = config.query_log_retention_days
    if (request.headers.get('Accept')?.includes('application/x-ndjson')) {
      return streamQueryLogPrune(retentionDays, requestId)
    }
    return json(await pruneQueryLogs(retentionDays, requestId))
  } catch (error) {
    logger.error('query_log_database_prune_failed', { request_id: requestId, ...errorMetadata(error) })
    return json({ error: 'Query log database could not be pruned.' }, 500)
  }
}

async function pruneQueryLogs(
  retentionDays: number,
  requestId: string,
  onProgress?: (percent: number) => void,
): Promise<QueryLogPruneResult> {
  const deleted = await queryLogStore.prune(retentionDays, onProgress)
  const result = { deleted, retention_days: retentionDays }
  logger.info('query_log_database_pruned', { request_id: requestId, ...result })
  return result
}

function streamQueryLogPrune(retentionDays: number, requestId: string): Response {
  const encoder = new TextEncoder()
  let disconnected = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: QueryLogPruneEvent) => {
        if (!disconnected) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
      }
      send({ type: 'progress', percent: 0 })
      void pruneQueryLogs(retentionDays, requestId, (percent) => send({ type: 'progress', percent }))
        .then((result) => send({ type: 'complete', result }))
        .catch((error: unknown) => {
          logger.error('query_log_database_prune_failed', { request_id: requestId, ...errorMetadata(error) })
          send({ type: 'error', error: 'Query log database could not be pruned.' })
        })
        .finally(() => {
          if (!disconnected) controller.close()
        })
    },
    cancel() {
      disconnected = true
    },
  })
  return new Response(body, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  } })
}

async function serveStaticFile(url: URL): Promise<Response> {
  const distDir = resolve('./dist')
  const requestedPath = decodeURIComponent(url.pathname).replace(/^\/+/, '')
  const filePath = resolve(distDir, requestedPath || 'index.html')
  if (filePath !== distDir && !filePath.startsWith(`${distDir}${sep}`))
    return new Response('Not found.', { status: 404 })
  const file = Bun.file(filePath)
  if (await file.exists()) return new Response(file)
  const index = Bun.file(resolve(distDir, 'index.html'))
  return (await index.exists()) ? new Response(index) : new Response('Build the frontend first.', { status: 404 })
}

export const server = Bun.serve({
  hostname: host,
  port,
  async fetch(request) {
    const requestId = randomUUID()
    const url = new URL(request.url)
    const startedAt = performance.now()
    logger.debug('http_request_received', { request_id: requestId, method: request.method, path: url.pathname })

    let response: Response
    try {
      response = await routeRequest(request, requestId)
    } catch (error) {
      logger.error('http_request_failed', {
        request_id: requestId,
        method: request.method,
        path: url.pathname,
        ...errorMetadata(error),
      })
      logger.debug('http_request_failure_details', {
        request_id: requestId,
        stack: error instanceof Error ? error.stack : undefined,
      })
      response = json({ error: 'Internal server error.' }, 500)
    }

    const headers = new Headers(response.headers)
    headers.set('X-Request-Id', requestId)
    logger.debug('http_request_completed', {
      request_id: requestId,
      method: request.method,
      path: url.pathname,
      status: response.status,
      duration_ms: Math.round((performance.now() - startedAt) * 100) / 100,
    })
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  },
})

logger.info('server_started', {
  bind_host: host,
  port: server.port,
  config_file: basename(configPath),
  log_level: process.env.LOG_LEVEL ?? 'info',
})

await refreshQueryLogCollectionConfig()
// Refresh file-based configuration independently; this does not pace upstream polling.
const queryLogConfigRefreshInterval = setInterval(
  () => void refreshQueryLogCollectionConfig(),
  queryLogConfigRefreshIntervalMs,
)
queryLogConfigRefreshInterval.unref?.()

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    logger.info('server_stopping', { signal })
    clearInterval(queryLogConfigRefreshInterval)
    void queryLogCollector.stop()
    server.stop(true)
  })
}
