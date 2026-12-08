import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import type { MintedApiKey, Room } from './client'
import { MageClient } from './client'
import { loadConfig, updateConfig } from './config'
import { CliError } from './context'
import * as output from './output'
import { promptSelect } from './prompt'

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

/**
 * Make the CLI's own key with the signed-in session, retire the CLI-made key
 * it replaces (best-effort; only keys the CLI made carry an id), and store it.
 */
export async function mintCliKey(bearer: MageClient, baseUrl: string): Promise<MintedApiKey> {
  const previous = loadConfig()
  const minted = await bearer.mintApiKey(`CLI — ${hostname()}`, randomUUID())

  if (previous.apiKey && previous.apiKeyId && previous.baseUrl === baseUrl) {
    try {
      await bearer.revokeApiKey(previous.apiKeyId)
    } catch {}
  }

  updateConfig((cfg) => {
    cfg.apiKey = minted.key
    cfg.apiKeyId = minted.id
    cfg.baseUrl = baseUrl
    delete cfg.roomId
    delete cfg.roomName
  })
  return minted
}

/** Store the room this machine's uploads land in. */
export function useRoom(room: Room): void {
  updateConfig((cfg) => {
    cfg.roomId = room.id
    cfg.roomName = room.name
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
