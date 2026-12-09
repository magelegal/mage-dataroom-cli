import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { MintedApiKey, Room } from './client'
import { ApiError, MageClient } from './client'
import type { MageConfig, StoredOrganization } from './config'
import {
  currentOrganization,
  findOrganization,
  loadConfig,
  storeOrganization,
  UNNAMED_ORGANIZATION,
  updateConfig,
} from './config'
import { CliError } from './context'
import * as output from './output'
import { promptSelect } from './prompt'
import type { SignedInSession } from './session'

export const NO_ROOMS_YET = 'You have no deals yet. Create one in Mage, then run `mage use <deal>`.'

/**
 * Resolve which room to use: an explicit selector (exact id, else
 * case-insensitive exact name), the only room, or an interactive pick.
 */
export async function chooseRoom(rooms: Room[], selector: string | undefined): Promise<Room> {
  if (rooms.length === 0) throw new CliError(NO_ROOMS_YET)

  if (selector) {
    const wanted = selector.trim()
    const byId = rooms.find((r) => r.id === wanted)
    if (byId) return byId
    const byName = rooms.filter((r) => r.name.toLowerCase() === wanted.toLowerCase())
    if (byName.length === 1) return byName[0]!
    if (byName.length > 1) {
      throw new CliError(`Several deals are named "${wanted}". Pick one by id:\n${roomLines(rooms, undefined)}`)
    }
    throw new CliError(`No deal matches "${wanted}". Your deals:\n${roomLines(rooms, undefined)}`)
  }

  if (rooms.length === 1) return rooms[0]!

  output.printEvenInJsonMode(`You have ${rooms.length} deals:\n`)
  rooms.forEach((r, i) => {
    output.printEvenInJsonMode(`  ${i + 1}. ${r.name}  ${output.colors.dim(`(${docCount(r)})`)}\n`)
  })
  const picked = await promptSelect('Select a deal', rooms.length)
  return rooms[picked - 1]!
}

async function mintAskingForImport(bearer: MageClient, name: string): Promise<MintedApiKey> {
  try {
    return await bearer.mintApiKey(name, ['download', 'organize', 'import'], randomUUID())
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 403) throw err
    return bearer.mintApiKey(name, ['download', 'organize'], randomUUID())
  }
}

/**
 * Make the CLI's own key with the signed-in session and store it under its
 * organization (as the server names it, else as the session does), keeping
 * the other organizations. The CLI-made key it replaces in that organization
 * is retired (best-effort; only keys the CLI made carry an id).
 */
export async function mintCliKey(
  bearer: MageClient,
  baseUrl: string,
  session: SignedInSession,
): Promise<MintedApiKey> {
  const previous = loadConfig()
  const minted = await mintAskingForImport(bearer, `CLI — ${hostname()}`)
  const named = await new MageClient(baseUrl, minted.key).getContext().catch(() => null)
  const id = named?.organizationId ?? session.organizationId ?? UNNAMED_ORGANIZATION
  const name = named?.organizationName ?? session.organizationName ?? previous.organizations?.[id]?.name ?? id

  const replaced =
    previous.baseUrl === baseUrl
      ? [previous.organizations?.[id], previous.organizations?.[UNNAMED_ORGANIZATION]]
      : []
  const retired = new Set<string>()
  for (const org of replaced) {
    if (!org?.apiKeyId || retired.has(org.apiKeyId)) continue
    retired.add(org.apiKeyId)
    try {
      await bearer.revokeApiKey(org.apiKeyId)
    } catch {}
  }

  storeOrganization(baseUrl, id, {
    name,
    apiKey: minted.key,
    apiKeyId: minted.id,
    oauth: {
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      clientId: session.clientId,
      ...(session.email ? { email: session.email } : {}),
    },
  })
  return minted
}

/** A stored organization by id or name, or the error listing the ones this computer is signed in to. */
export function requireOrganization(cfg: MageConfig, selector: string): { id: string; org: StoredOrganization } {
  const found = findOrganization(cfg, selector)
  if (found) return found
  const stored = Object.entries(cfg.organizations ?? {})
  throw new CliError(
    stored.length
      ? `This computer isn't signed in to an organization called "${selector}". It is signed in to:\n` +
          stored.map(([id, org]) => `  ${id}  ${org.name}`).join('\n')
      : 'This computer isn’t signed in to any organization.',
  )
}

export const USE_NEEDS_ROOM_ID =
  'This computer signs in with MAGE_API_KEY, so set MAGE_ROOM_ID to the deal\'s id.'

/** Store the deal this machine works in, for the current organization. */
export function useRoom(room: Room): void {
  updateConfig((cfg) => {
    const current = currentOrganization(cfg)
    if (!current) throw new CliError(USE_NEEDS_ROOM_ID)
    current.org.roomId = room.id
    current.org.roomName = room.name
  })
}

export function docCount(room: Room): string {
  return `${room.documentCount} document${room.documentCount === 1 ? '' : 's'}`
}

/**
 * The web app that fronts this API host: `api.X` pairs with `X` and
 * `api-<env>.X` with `<env>.X`. Anything unrecognizable falls back to production.
 */
export function webAppUrl(baseUrl: string): string {
  try {
    const host = new URL(baseUrl).host
    if (host.startsWith('api.')) return `https://${host.slice('api.'.length)}`
    if (host.startsWith('api-')) return `https://${host.slice('api-'.length)}`
  } catch {}
  return 'https://magelegal.com'
}

/** "24 documents in 6 folders" / "empty and ready": the post-bind proof-of-life. */
export function roomSnapshot(docs: Array<{ folderPath: string | null }>): string {
  if (docs.length === 0) return 'empty and ready'
  const folders = new Set(docs.map((d) => d.folderPath ?? 'Unsorted'))
  const docPart = `${docs.length} document${docs.length === 1 ? '' : 's'}`
  return `${docPart} in ${folders.size} folder${folders.size === 1 ? '' : 's'}`
}

/** One line per room, for lists inside error messages and `mage rooms`. */
export function roomLines(rooms: Room[], boundRoomId: string | undefined): string {
  return rooms
    .map((r) => {
      const marker = r.id === boundRoomId ? '*' : ' '
      return ` ${marker} ${r.name}  ${output.colors.dim(`${docCount(r)} • id ${r.id}`)}`
    })
    .join('\n')
}
