import { MageClient } from '../../client'
import { clearAuth, loadConfig, resolveSettings } from '../../config'
import * as output from '../../output'
import { getSession } from '../../session'

/**
 * Sign this machine out. A key the CLI made for itself is revoked
 * server-side too (best-effort, using the cached browser session, never by
 * launching a new one); a key made in Settings is the user's to manage, so it
 * is only removed locally.
 */
export async function logoutCommand(opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  const cfg = loadConfig()
  const settings = resolveSettings(opts)
  const hadCredentials = Boolean(cfg.apiKey || cfg.oauth)

  let revoked = false
  if (settings.apiKey && settings.apiKeyId && settings.oauth) {
    try {
      const session = await getSession(settings, { isInteractive: false })
      const client = new MageClient(settings.baseUrl, { kind: 'bearer', token: session.accessToken })
      await client.revokeApiKey(settings.apiKeyId)
      revoked = true
    } catch {}
  }
  clearAuth()

  if (opts.json) {
    output.printJson({ loggedOut: true, hadCredentials, keyRevoked: revoked })
    return
  }
  if (!hadCredentials) {
    output.success('No stored credentials to remove.')
    return
  }
  output.success(
    revoked
      ? 'Logged out. The CLI’s key was revoked and removed from this machine.'
      : 'Logged out. The credentials were removed from this machine.',
  )
  if (!revoked && settings.apiKey) {
    output.info('To fully revoke a key, revoke it in Mage under Settings, API keys.')
  }
}
