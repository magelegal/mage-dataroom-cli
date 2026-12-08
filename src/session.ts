import { spawn } from 'node:child_process'
import { ApiError, fetchAuthConfig, finishFirmChoice } from './client'
import type { MageConfig, ResolvedSettings, StoredOAuth } from './config'
import { currentOrganization, loadConfig, updateConfig } from './config'
import { CliError } from './context'
import * as output from './output'
import { promptSelect } from './prompt'
import type { DeviceAuthorization, Firm, TokenGrant } from './workos'
import {
  FirmChoiceRequired,
  OAuthError,
  decodeJwtExp,
  pollForTokens,
  refreshTokenGrant,
  startDeviceAuthorization,
} from './workos'

const REFRESH_BEFORE_EXPIRY_MS = 60_000

/** Injectable seams for tests; every default is the real thing. */
export interface SessionHooks {
  refresh?: typeof refreshTokenGrant
  deviceFlow?: (clientId: string) => Promise<TokenGrant>
  fetchConfig?: typeof fetchAuthConfig
  load?: typeof loadConfig
  persist?: (oauth: StoredOAuth) => void
  now?: () => number
  isInteractive?: boolean
  noBrowser?: boolean
  organizationId?: string
  chooseFirm?: (firms: Firm[]) => Promise<string>
  finishFirmChoice?: typeof finishFirmChoice
}

function firmLines(firms: Firm[]): string {
  return firms.map((f) => `  ${f.id}  ${f.name}`).join('\n')
}

async function chooseFirmAtPrompt(firms: Firm[]): Promise<string> {
  output.printEvenInJsonMode(
    `\nYou are in more than one organization in Mage. Which one do you want to sign in to?\n` +
      firms.map((f, i) => `  ${i + 1}. ${f.name}`).join('\n') +
      '\n',
  )
  const n = await promptSelect('Organization', firms.length)
  return firms[n - 1]!.id
}

async function pickFirm(firms: Firm[], hooks: SessionHooks): Promise<string> {
  if (hooks.organizationId) {
    if (firms.some((f) => f.id === hooks.organizationId)) return hooks.organizationId
    throw new CliError(`You are not in an organization with the id ${hooks.organizationId}. Use one of these:\n${firmLines(firms)}`)
  }
  const interactive = hooks.isInteractive ?? Boolean(process.stdin.isTTY)
  if (interactive) return (hooks.chooseFirm ?? chooseFirmAtPrompt)(firms)
  throw new CliError(
    `You are in more than one organization in Mage. Run \`mage login --org <id>\` with one of these organizations:\n${firmLines(firms)}`,
  )
}

async function deviceFlowInOneFirm(
  settings: ResolvedSettings,
  clientId: string,
  hooks: SessionHooks,
): Promise<{ grant: TokenGrant; firm?: Firm }> {
  try {
    const grant = hooks.deviceFlow
      ? await hooks.deviceFlow(clientId)
      : await runInteractiveDeviceFlow(clientId, { noBrowser: hooks.noBrowser })
    return { grant }
  } catch (err) {
    if (!(err instanceof FirmChoiceRequired)) throw err
    const organizationId = await pickFirm(err.firms, hooks)
    const grant = await (hooks.finishFirmChoice ?? finishFirmChoice)(settings.baseUrl, err.pendingToken, organizationId)
    return { grant, firm: err.firms.find((f) => f.id === organizationId) }
  }
}

function persistToCurrentOrganization(oauth: StoredOAuth): void {
  updateConfig((cfg) => {
    const current = currentOrganization(cfg)
    if (current) current.org.oauth = oauth
  })
}

function currentOrganizationSession(): MageConfig {
  return { oauth: currentOrganization(loadConfig())?.org.oauth }
}

function persistGrant(clientId: string, grant: TokenGrant, hooks: SessionHooks): StoredOAuth {
  const oauth: StoredOAuth = {
    accessToken: grant.access_token,
    refreshToken: grant.refresh_token,
    clientId,
    email: grant.user?.email,
  }
  ;(hooks.persist ?? persistToCurrentOrganization)(oauth)
  return oauth
}

function organizationIdIn(accessToken: string): string | undefined {
  const payload = accessToken.split('.')[1]
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { org_id?: unknown }
    return typeof claims.org_id === 'string' && claims.org_id ? claims.org_id : undefined
  } catch {
    return undefined
  }
}

/** A fresh sign-in, and the organization it is for: the one the person picked
    when they are in several, else the one the session names. */
export interface SignedInSession extends StoredOAuth {
  organizationId?: string
  organizationName?: string
}

/**
 * The deployment's public client id: an env override for edge cases, else
 * discovery from whatever API host the CLI is pointed at.
 */
export async function resolveClientId(settings: ResolvedSettings, hooks: SessionHooks = {}): Promise<string> {
  const fromEnv = process.env.MAGE_OAUTH_CLIENT_ID?.trim()
  if (fromEnv) return fromEnv
  try {
    return (await (hooks.fetchConfig ?? fetchAuthConfig)(settings.baseUrl)).clientId
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      throw new CliError(
        'Browser login isn’t enabled on this deployment yet. Use `mage login <key>` meanwhile.',
      )
    }
    throw err
  }
}

/** The platform's open-a-URL command, or null when there isn't a sane one. */
export function browserCommand(url: string, platform: NodeJS.Platform): { cmd: string; args: string[] } | null {
  if (platform === 'darwin') return { cmd: 'open', args: [url] }
  if (platform === 'linux') return { cmd: 'xdg-open', args: [url] }
  if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', '', url] }
  return null
}

/**
 * Explain the device-code comparison in terms of the terminal that owns it.
 * Agent-run commands can hide that terminal inside a running task.
 */
export function deviceApprovalInstructions(
  device: Pick<DeviceAuthorization, 'user_code' | 'verification_uri_complete'>,
  openBrowser: boolean,
): string {
  return (
    `\n  Code shown in this terminal: ${device.user_code}\n` +
    `  Compare it with the code in the browser.\n` +
    `  If an AI agent ran this command, ask it to show you this code in chat.\n` +
    `  Only approve the browser prompt if both codes match.\n\n` +
    (openBrowser
      ? `  Opening ${device.verification_uri_complete}\n  (if the browser didn't open, visit that URL yourself)\n\n`
      : `  Visit ${device.verification_uri_complete}\n  (on any device. Your phone works too)\n\n`) +
    `  Waiting for approval…`
  )
}

function tryOpenBrowser(url: string): void {
  const opener = browserCommand(url, process.platform)
  if (!opener) return
  try {
    const child = spawn(opener.cmd, opener.args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
  } catch {}
}

function isRemoteShell(): boolean {
  return Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY)
}

async function runInteractiveDeviceFlow(clientId: string, opts: { noBrowser?: boolean } = {}): Promise<TokenGrant> {
  const device = await startDeviceAuthorization(clientId)
  const openBrowser = !opts.noBrowser && !isRemoteShell()
  output.printEvenInJsonMode(deviceApprovalInstructions(device, openBrowser))
  if (openBrowser) tryOpenBrowser(device.verification_uri_complete)
  try {
    return await pollForTokens(clientId, device, { onPoll: () => output.printEvenInJsonMode('.') })
  } finally {
    output.printEvenInJsonMode('\n\n')
  }
}

/**
 * Run the browser device flow and persist the resulting session. `mage login`
 * calls this unconditionally — logging in should always mean a fresh approval,
 * never silently reusing whoever was cached.
 */
export async function loginSession(settings: ResolvedSettings, hooks: SessionHooks = {}): Promise<SignedInSession> {
  const clientId = await resolveClientId(settings, hooks)
  const { grant, firm } = await deviceFlowInOneFirm(settings, clientId, hooks)
  const oauth = persistGrant(clientId, grant, hooks)
  return {
    ...oauth,
    organizationId: firm?.id ?? organizationIdIn(oauth.accessToken),
    organizationName: firm?.name,
  }
}

/**
 * A working session for `rooms` / `use`: the cached one when fresh, a silent
 * refresh when stale, a browser re-approve when dead. Non-interactive callers
 * with a dead session get a clear "run `mage login`" instead of a hung poll.
 */
export async function getSession(settings: ResolvedSettings, hooks: SessionHooks = {}): Promise<StoredOAuth> {
  const now = hooks.now ?? Date.now
  const stored = (hooks.load ?? currentOrganizationSession)().oauth

  if (stored) {
    const exp = decodeJwtExp(stored.accessToken)
    if (exp !== null && exp * 1000 - now() > REFRESH_BEFORE_EXPIRY_MS) return stored

    try {
      const grant = await (hooks.refresh ?? refreshTokenGrant)(stored.clientId, stored.refreshToken)
      return persistGrant(stored.clientId, grant, hooks)
    } catch (err) {
      if (!(err instanceof OAuthError && err.code === 'invalid_grant')) throw err
    }
  }

  const interactive = hooks.isInteractive ?? Boolean(process.stderr.isTTY)
  if (!interactive) {
    throw new CliError('Your Mage session has expired or was revoked. Run `mage login` to sign in again.')
  }
  return loginSession(settings, hooks)
}
