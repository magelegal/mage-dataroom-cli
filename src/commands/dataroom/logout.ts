import { MageClient } from '../../client'
import type { ResolvedSettings, StoredOrganization } from '../../config'
import { requireOrganization } from '../../binding'
import { clearAuth, loadConfig, removeOrganization, resolveSettings, updateConfig } from '../../config'
import * as output from '../../output'
import { getSession } from '../../session'

async function revokeCliKey(settings: ResolvedSettings, id: string, org: StoredOrganization): Promise<boolean> {
  if (!org.apiKeyId || !org.oauth) return false
  try {
    const session = await getSession(settings, {
      isInteractive: false,
      load: () => ({ oauth: org.oauth }),
      persist: (oauth) =>
        updateConfig((cfg) => {
          const stored = cfg.organizations?.[id]
          if (stored) stored.oauth = oauth
        }),
    })
    const client = new MageClient(settings.baseUrl, { kind: 'bearer', token: session.accessToken })
    await client.revokeApiKey(org.apiKeyId)
    return true
  } catch {
    return false
  }
}

/**
 * Sign this machine out of every organization, or of one with `--org`. A key
 * the CLI made for itself is revoked server-side too (best-effort, using that
 * organization's cached browser session, never by launching a new one); a key
 * made in Settings is the user's to manage, so it is only removed locally.
 */
export async function logoutCommand(opts: { apiUrl?: string; json?: boolean; org?: string }): Promise<void> {
  const cfg = loadConfig()
  const settings = resolveSettings(opts)
  const stored = Object.entries(cfg.organizations ?? {})

  let targets = stored
  if (opts.org) {
    const found = requireOrganization(cfg, opts.org)
    targets = [[found.id, found.org]]
  }

  const organizations: Array<{ id: string; name: string; keyRevoked: boolean }> = []
  for (const [id, org] of targets) {
    organizations.push({ id, name: org.name, keyRevoked: await revokeCliKey(settings, id, org) })
  }
  if (opts.org) removeOrganization(targets[0]![0])
  else clearAuth()

  const hadCredentials = targets.length > 0
  const keyRevoked = hadCredentials && organizations.every((o) => o.keyRevoked)

  if (opts.json) {
    output.printJson({ loggedOut: true, hadCredentials, keyRevoked, organizations })
    return
  }
  if (!hadCredentials) {
    output.success('No stored credentials to remove.')
    return
  }
  if (opts.org) {
    const { name } = organizations[0]!
    output.success(
      keyRevoked
        ? `Logged out of ${name}. The CLI’s key was revoked and removed from this machine.`
        : `Logged out of ${name}. Its key was removed from this machine.`,
    )
    const left = Object.values(loadConfig().organizations ?? {}).map((o) => o.name)
    if (left.length) output.info(`Still signed in to: ${left.join(', ')}.`)
  } else if (organizations.length > 1) {
    output.success(
      keyRevoked
        ? `Logged out of ${organizations.length} organizations. The CLI’s keys were revoked and removed from this machine.`
        : `Logged out of ${organizations.length} organizations. The keys were removed from this machine.`,
    )
  } else {
    output.success(
      keyRevoked
        ? 'Logged out. The CLI’s key was revoked and removed from this machine.'
        : 'Logged out. The credentials were removed from this machine.',
    )
  }
  if (!keyRevoked) {
    output.info('To fully revoke a key, revoke it in Mage under Settings, API keys.')
  }
}
