import type { AdGuardServerConfig } from '../src/models/config'

type AdGuardRequestOptions = Pick<RequestInit, 'redirect' | 'signal'>

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') end -= 1
  return value.slice(0, end)
}

function adGuardHeaders(server: AdGuardServerConfig): Headers {
  const headers = new Headers()
  if (server.username || server.password) {
    const credentials = Buffer.from(`${server.username}:${server.password}`).toString('base64')
    headers.set('Authorization', `Basic ${credentials}`)
  }
  return headers
}

export async function adGuardRequest(
  server: AdGuardServerConfig,
  path: string,
  body?: unknown,
  requestOptions: AdGuardRequestOptions = {},
): Promise<unknown> {
  const headers = adGuardHeaders(server)
  const timeout = AbortSignal.timeout(8_000)
  const options: RequestInit = {
    headers,
    signal: requestOptions.signal ? AbortSignal.any([requestOptions.signal, timeout]) : timeout,
    ...(requestOptions.redirect ? { redirect: requestOptions.redirect } : {}),
  }
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    options.method = 'POST'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(`${trimTrailingSlashes(server.url)}${path}`, options)
  if (!response.ok) throw new Error(`AdGuard Home returned HTTP ${response.status}.`)
  if (response.status === 204) return null
  const text = await response.text()
  return text ? (JSON.parse(text) as unknown) : null
}
