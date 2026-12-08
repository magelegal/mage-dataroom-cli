import { CliError } from './context'

const WORKOS_BASE = 'https://api.workos.com'

export interface DeviceAuthorization {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

export interface TokenGrant {
  access_token: string
  refresh_token: string
  user?: { email?: string }
}

/** A structured error from the WorkOS token endpoint (`error` field). */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    detail?: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(detail || code)
    this.name = 'OAuthError'
  }
}

export interface Firm {
  id: string
  name: string
}

export class FirmChoiceRequired extends Error {
  constructor(
    readonly pendingToken: string,
    readonly firms: Firm[],
  ) {
    super('organization_selection_required')
    this.name = 'FirmChoiceRequired'
  }
}

function firmChoiceFrom(err: OAuthError): FirmChoiceRequired {
  const token = err.body.pending_authentication_token
  const orgs = Array.isArray(err.body.organizations) ? err.body.organizations : []
  const firms = orgs.flatMap((o: unknown): Firm[] => {
    if (typeof o !== 'object' || o === null) return []
    const { id, name } = o as { id?: unknown; name?: unknown }
    return typeof id === 'string' ? [{ id, name: typeof name === 'string' ? name : id }] : []
  })
  if (typeof token !== 'string' || firms.length === 0) {
    throw new CliError('Sign-in failed (organization_selection_required without an organization list).')
  }
  return new FirmChoiceRequired(token, firms)
}

interface Hooks {
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  onPoll?: () => void
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function postForm<T>(path: string, form: Record<string, string>): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${WORKOS_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
    })
  } catch (err) {
    throw new CliError(`Could not reach the sign-in service at ${WORKOS_BASE} (${(err as Error).message})`)
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const code =
      typeof data.error === 'string' ? data.error : typeof data.code === 'string' ? data.code : `http_${res.status}`
    const description = data.error_description ?? data.message
    throw new OAuthError(code, typeof description === 'string' ? description : undefined, data)
  }
  return data as T
}

/** Ask WorkOS for a device code the user can approve in their browser. */
export function startDeviceAuthorization(clientId: string): Promise<DeviceAuthorization> {
  return postForm<DeviceAuthorization>('/user_management/authorize/device', { client_id: clientId })
}

/**
 * Poll the token endpoint until the browser approval lands. Respects the
 * server-directed `interval`, backs off on `slow_down`, and enforces the
 * device code's own deadline so a wedged approval can't spin forever.
 */
export async function pollForTokens(
  clientId: string,
  device: DeviceAuthorization,
  hooks: Hooks = {},
): Promise<TokenGrant> {
  const sleep = hooks.sleep ?? realSleep
  const now = hooks.now ?? Date.now
  const deadline = now() + device.expires_in * 1000
  let intervalMs = Math.max(device.interval, 1) * 1000

  while (true) {
    if (now() >= deadline) {
      throw new CliError('The login code expired before it was approved. Run `mage login` to try again.')
    }
    await sleep(intervalMs)
    hooks.onPoll?.()
    try {
      return await postForm<TokenGrant>('/user_management/authenticate', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: device.device_code,
        client_id: clientId,
      })
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err
      if (err.code === 'authorization_pending') continue
      if (err.code === 'organization_selection_required') throw firmChoiceFrom(err)
      if (err.code === 'slow_down') {
        intervalMs += 5000
        continue
      }
      if (err.code === 'access_denied') {
        throw new CliError('Login was denied in the browser.')
      }
      if (err.code === 'expired_token') {
        throw new CliError('The login code expired before it was approved. Run `mage login` to try again.')
      }
      throw new CliError(`Sign-in failed (${err.code}${err.message !== err.code ? `: ${err.message}` : ''}).`)
    }
  }
}

/**
 * Spend a refresh token for a fresh access + refresh pair. Throws
 * `OAuthError('invalid_grant')` when the token is dead (revoked, expired
 * session, or already spent) — the caller decides whether to fall back to a
 * fresh device flow.
 */
export function refreshTokenGrant(clientId: string, refreshToken: string): Promise<TokenGrant> {
  return postForm<TokenGrant>('/user_management/authenticate', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  })
}

/**
 * A JWT's `exp` (epoch seconds) WITHOUT verifying the signature — this is an
 * expiry pre-check for tokens we already trust, not validation (the API
 * verifies every token server-side). `null` on anything malformed, which
 * callers treat as "refresh now".
 */
export function decodeJwtExp(token: string): number | null {
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof claims.exp === 'number' ? claims.exp : null
  } catch {
    return null
  }
}
