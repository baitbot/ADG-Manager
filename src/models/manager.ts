export const writeTokenKey = 'adg-manager-write-token'
export type CachedWriteToken = { token: string; expiresAt: number | null }

export function readCachedWriteToken(): CachedWriteToken {
  try {
    const cached = window.localStorage.getItem(writeTokenKey)
    if (!cached) return { token: '', expiresAt: null }
    const value: unknown = JSON.parse(cached)
    if (
      typeof value !== 'object' ||
      value === null ||
      !('token' in value) ||
      typeof value.token !== 'string' ||
      !('expiresAt' in value) ||
      typeof value.expiresAt !== 'number' ||
      value.expiresAt <= Date.now()
    ) {
      window.localStorage.removeItem(writeTokenKey)
      return { token: '', expiresAt: null }
    }
    return { token: value.token, expiresAt: value.expiresAt }
  } catch {
    return { token: '', expiresAt: null }
  }
}

export function clearCachedWriteToken() {
  try {
    window.localStorage.removeItem(writeTokenKey)
  } catch {
    // Storage may be unavailable.
  }
}

export async function readSessionExpiry(response: Response): Promise<number> {
  const value: unknown = await response.json()
  if (typeof value !== 'object' || value === null || !('expiresAt' in value) || typeof value.expiresAt !== 'number')
    throw new Error('Manager returned an invalid session response.')
  return value.expiresAt
}
