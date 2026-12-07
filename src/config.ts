import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

/** The Mage API. Override with `MAGE_API_URL` or `--api-url`. */
export const DEFAULT_BASE_URL = 'https://api.magelegal.com'

/** Hosts of the standalone data room API this CLI used to talk to. A config
    written against one holds credentials that no longer sign in. */
export const RETIRED_HOST_PREFIX = 'api-dataroom.'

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

export interface MageConfig {
  apiKey?: string
  apiKeyId?: string
  roomId?: string
  roomName?: string
  baseUrl?: string
  oauth?: StoredOAuth
}

export interface ResolvedSettings {
  apiKey?: string
  apiKeyId?: string
  roomId?: string
  roomName?: string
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

export function loadConfig(): MageConfig {
  const path = configPath()
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as MageConfig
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

function writeConfig(cfg: MageConfig): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  replaceOwnerOnlyFileAtomically(configPath(), JSON.stringify(cfg, null, 2) + '\n')
}

export function saveConfig(patch: Partial<MageConfig>): MageConfig {
  const next = { ...loadConfig(), ...patch }
  writeConfig(next)
  return next
}

/**
 * Read-modify-write in one atomic step. Call sites that switch auth methods or
 * drop fields say exactly what they mean (`delete cfg.oauth`) instead of
 * routing through bespoke helpers.
 */
export function updateConfig(mutate: (cfg: MageConfig) => void): MageConfig {
  const cfg = loadConfig()
  mutate(cfg)
  writeConfig(cfg)
  return cfg
}

/** Drop every stored credential + the room binding; keep non-secret preferences. */
export function clearAuth(): void {
  updateConfig((cfg) => {
    delete cfg.apiKey
    delete cfg.apiKeyId
    delete cfg.roomId
    delete cfg.roomName
    delete cfg.oauth
  })
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * Merge env, file, and CLI flags into the effective settings. Precedence
 * (highest first): explicit `--api-url`, environment, config file, built-in
 * default. The API key and room id likewise prefer the environment so a
 * headless run needs no `mage login`. When the env key wins, the file's
 * `apiKeyId` is withheld — it describes the file's key, not the env's.
 */
export function resolveSettings(opts: { apiUrl?: string } = {}): ResolvedSettings {
  const loaded = loadConfig()
  const signedInBeforeMove = isRetiredHost(loaded.baseUrl)
  const file: MageConfig = signedInBeforeMove ? {} : loaded
  const envKey = process.env.MAGE_API_KEY?.trim()
  return {
    signedInBeforeMove,
    apiKey: envKey || file.apiKey,
    apiKeyId: envKey ? undefined : file.apiKeyId,
    roomId: process.env.MAGE_ROOM_ID?.trim() || file.roomId,
    roomName: file.roomName,
    oauth: file.oauth,
    baseUrl: stripTrailingSlash(
      opts.apiUrl?.trim() ||
        process.env.MAGE_API_URL?.trim() ||
        file.baseUrl ||
        DEFAULT_BASE_URL,
    ),
  }
}
