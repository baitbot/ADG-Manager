export const managerRequestHeaders = { 'X-Manager-Request': '1' }

export async function getError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string }
    return body.error ?? `Request failed (${response.status}).`
  } catch {
    return `Request failed (${response.status}).`
  }
}
