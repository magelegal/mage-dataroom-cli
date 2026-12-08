import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** The Mage API. Override with `MAGE_API_URL` or `--api-url`. */
export const DEFAULT_BASE_URL = 'https://api.magelegal.com'

/** Hosts of the standalone data room API this CLI used to talk to. A config
    written against one holds credentials that no longer sign in. */
export const RETIRED_HOST_PREFIX = 'api-dataroom.'

/** Where a key whose organization the server doesn't name is stored: a key
    saved by an earlier CLI, or a pasted key. The next sign-in replaces it. */
export const UNNAMED_ORGANIZATION = 'default'

export function isRetiredHost(url: string | undefined): boolean {
  if (!url) return false
  try {
    return new URL(url).host.startsWith(RETIRED_HOST_PREFIX)
  } catch {
    return false
  }
}

/** A cached WorkOS session (control-plane only — data commands never read it). */
export interface StoredOAuth {
  accessToken: string
  refreshToken: string
  clientId: string
  email?: string
}

/** One organization this machine is signed in to: its key, the deal chosen
    in it, and the browser session that made the key (if the CLI made it). */
export interface StoredOrganization {
  name: string
  apiKey: string
  apiKeyId?: string
  roomId?: string
  roomName?: string
  oauth?: StoredOAuth
}

/** The single key an earlier CLI stored at the top of the file. It loads as
    one organization and is written back in the per-organization shape. */
export interface SingleKeyFields {
  apiKey?: string
  apiKeyId?: string
  roomId?: string
  roomName?: string
  oauth?: StoredOAuth
}

export interface MageConfig extends SingleKeyFields {
  organizations?: Record<string, StoredOrganization>
  currentOrganization?: string
  baseUrl?: string
}

/** A key to run a command with, and the organization it belongs to. */
export interface OrganizationKey {
  id: string
  name: string
  apiKey: string
  roomId?: string
  roomName?: string
}

/** The effective settings. `organizations` lists every organization a command
    may run in: one when the key comes from `MAGE_API_KEY`, else each one this
    machine is signed in to. */
export interface ResolvedSettings {
  apiKey?: string
  apiKeyId?: string
  roomId?: string
  roomName?: string
  organizationId?: string
  organizationName?: string
  organizations?: OrganizationKey[]
  baseUrl: string
  oauth?: StoredOAuth
  signedInBeforeMove: boolean
}

/** The folder holding the CLI's own config (and so its credentials). */
export function configDir(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(base, 'mage')
}

export function configPath(): string {
  return join(configDir(), 'config.json')
}

function foldSingleKey(cfg: MageConfig): MageConfig {
  const { apiKey, apiKeyId, roomId, roomName, oauth, ...rest } = cfg
  if (!apiKey) return rest
  const previous = rest.organizations?.[UNNAMED_ORGANIZATION]
  const entry: StoredOrganization = { name: previous?.name ?? UNNAMED_ORGANIZATION, apiKey }
  if (apiKeyId) entry.apiKeyId = apiKeyId
  if (roomId) entry.roomId = roomId
  if (roomName) entry.roomName = roomName
  if (oauth) entry.oauth = oauth
  return {
    ...rest,
    organizations: { ...rest.organizations, [UNNAMED_ORGANIZATION]: entry },
    currentOrganization: UNNAMED_ORGANIZATION,
  }
}

export function loadConfig(): MageConfig {
  const path = configPath()
  if (!existsSync(path)) return {}
  try {
    return foldSingleKey(JSON.parse(readFileSync(path, 'utf8')) as MageConfig)
  } catch {
    return {}
  }
}

function replaceOwnerOnlyFileAtomically(path: string, text: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
  writeFileSync(tmp, text, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

function writeConfig(cfg: MageConfig): MageConfig {
  const folded = foldSingleKey(cfg)
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  replaceOwnerOnlyFileAtomically(configPath(), JSON.stringify(folded, null, 2) + '\n')
  return folded
}

export function saveConfig(patch: Partial<MageConfig>): MageConfig {
  return writeConfig({ ...loadConfig(), ...patch })
}

/**
 * Read-modify-write in one atomic step. Call sites that switch auth methods or
 * drop fields say exactly what they mean (`delete cfg.oauth`) instead of
 * routing through bespoke helpers.
 */
export function updateConfig(mutate: (cfg: MageConfig) => void): MageConfig {
  const cfg = loadConfig()
  mutate(cfg)
  return writeConfig(cfg)
}

/** Drop every stored credential and deal; keep non-secret preferences. */
export function clearAuth(): void {
  updateConfig((cfg) => {
    delete cfg.organizations
    delete cfg.currentOrganization
  })
}

/** The organization commands run in by default, if this machine has one. */
export function currentOrganization(cfg: MageConfig): { id: string; org: StoredOrganization } | undefined {
  const id = cfg.currentOrganization
  const org = id ? cfg.organizations?.[id] : undefined
  return id && org ? { id, org } : undefined
}

/** A stored organization, by its id or (case-insensitively) its name. */
export function findOrganization(
  cfg: MageConfig,
  selector: string,
): { id: string; org: StoredOrganization } | undefined {
  const wanted = selector.trim()
  const all = Object.entries(cfg.organizations ?? {})
  const match =
    all.find(([id]) => id === wanted) ?? all.find(([, org]) => org.name.toLowerCase() === wanted.toLowerCase())
  return match ? { id: match[0], org: match[1] } : undefined
}

/**
 * Store an organization's key and make it the current one, keeping the other
 * organizations. A key whose organization was never named is replaced, as
 * the single stored key always was. A sign-in against another API host starts
 * over, since keys from one host mean nothing to another.
 */
export function storeOrganization(baseUrl: string, id: string, org: StoredOrganization): void {
  updateConfig((cfg) => {
    const kept = cfg.baseUrl === baseUrl ? { ...cfg.organizations } : {}
    delete kept[UNNAMED_ORGANIZATION]
    cfg.organizations = { ...kept, [id]: org }
    cfg.currentOrganization = id
    cfg.baseUrl = baseUrl
  })
}

/** Forget one organization. Another one, if any is left, becomes current. */
export function removeOrganization(id: string): void {
  updateConfig((cfg) => {
    const rest = { ...cfg.organizations }
    delete rest[id]
    cfg.organizations = rest
    if (cfg.currentOrganization === id) {
      const next = Object.keys(rest)[0]
      if (next) cfg.currentOrganization = next
      else delete cfg.currentOrganization
    }
  })
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * Merge env, file, and CLI flags into the effective settings. Precedence
 * (highest first): explicit `--api-url`, environment, config file, built-in
 * default. The API key and room id likewise prefer the environment so a
 * headless run needs no `mage login`: an environment key is exactly one
 * organization. When the env key wins, the file's `apiKeyId` and session are
 * withheld — they describe the file's key, not the env's.
 */
export function resolveSettings(opts: { apiUrl?: string } = {}): ResolvedSettings {
  const loaded = loadConfig()
  const signedInBeforeMove = isRetiredHost(loaded.baseUrl)
  const file: MageConfig = signedInBeforeMove ? {} : loaded
  const current = currentOrganization(file)
  const envKey = process.env.MAGE_API_KEY?.trim()
  const roomId = process.env.MAGE_ROOM_ID?.trim() || current?.org.roomId
  const roomName = current?.org.roomName
  const baseUrl = stripTrailingSlash(
    opts.apiUrl?.trim() || process.env.MAGE_API_URL?.trim() || file.baseUrl || DEFAULT_BASE_URL,
  )

  if (envKey) {
    const id = UNNAMED_ORGANIZATION
    const name = UNNAMED_ORGANIZATION
    return {
      signedInBeforeMove,
      apiKey: envKey,
      roomId,
      roomName,
      organizationId: id,
      organizationName: name,
      organizations: [{ id, name, apiKey: envKey, roomId, roomName }],
      baseUrl,
    }
  }

  return {
    signedInBeforeMove,
    apiKey: current?.org.apiKey,
    apiKeyId: current?.org.apiKeyId,
    roomId,
    roomName,
    oauth: current?.org.oauth,
    organizationId: current?.id,
    organizationName: current?.org.name,
    organizations: Object.entries(file.organizations ?? {}).map(([id, org]) => ({
      id,
      name: org.name,
      apiKey: org.apiKey,
      roomId: org.roomId,
      roomName: org.roomName,
    })),
    baseUrl,
  }
}
