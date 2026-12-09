import { chooseRoom, requireOrganization, roomSnapshot, useRoom } from '../../binding'
import type { Room } from '../../client'
import { MageClient } from '../../client'
import { loadConfig, resolveSettings, updateConfig } from '../../config'
import { CHOOSE_A_ROOM, CliError, SIGN_IN_AGAIN } from '../../context'
import * as output from '../../output'

/** A client on this machine's API key, or a clear "log in first". */
export function keyClient(opts: { apiUrl?: string }): { client: MageClient; roomId?: string } {
  const settings = resolveSettings(opts)
  if (!settings.apiKey) {
    throw new CliError(settings.signedInBeforeMove ? SIGN_IN_AGAIN : 'Not logged in. Run `mage login`.')
  }
  return { client: new MageClient(settings.baseUrl, settings.apiKey), roomId: settings.roomId }
}

async function useOrganization(
  selector: string | undefined,
  organization: string,
  opts: { apiUrl?: string; json?: boolean },
): Promise<void> {
  const { id, org } = requireOrganization(loadConfig(), organization)
  const client = new MageClient(resolveSettings(opts).baseUrl, org.apiKey)
  const room: Room | undefined = selector ? await chooseRoom(await client.listRooms(), selector) : undefined
  updateConfig((cfg) => {
    cfg.currentOrganization = id
    const stored = cfg.organizations?.[id]
    if (stored && room) {
      stored.roomId = room.id
      stored.roomName = room.name
    }
  })
  const roomId = room?.id ?? org.roomId
  const roomName = room?.name ?? org.roomName

  if (opts.json) {
    output.printJson({ organizationId: id, organization: org.name, roomId: roomId ?? null, roomName: roomName ?? null })
    return
  }
  if (room) output.success(`Now using "${room.name}" in ${org.name}. ${roomSnapshot(await client.listDocuments(room.id))}.`)
  else if (roomName) output.success(`Now using ${org.name}, on the deal "${roomName}".`)
  else output.success(`Now using ${org.name}. Choose a deal there with \`mage use <deal>\`.`)
  if (process.env.MAGE_API_KEY?.trim()) output.warn('MAGE_API_KEY is set, so commands still use that key.')
}

function showCurrentRoom(opts: { apiUrl?: string; json?: boolean }): void {
  const settings = resolveSettings(opts)
  if (!settings.roomId) throw new CliError(CHOOSE_A_ROOM)
  if (opts.json) {
    output.printJson({ roomId: settings.roomId, roomName: settings.roomName ?? null })
    return
  }
  const named = settings.roomName ? `"${settings.roomName}"` : 'the deal'
  output.info(`Using ${named}, id ${settings.roomId}.`)
}

/**
 * Point this machine at another of your deals. With no deal named, show the
 * one in use and its id. With `--org`, switch to that
 * organization first (and, with no deal named, only switch).
 */
export async function useCommand(
  selector: string | undefined,
  opts: { apiUrl?: string; json?: boolean; org?: string },
): Promise<void> {
  if (opts.org) return useOrganization(selector, opts.org, opts)
  if (!selector) return showCurrentRoom(opts)

  const { client, roomId } = keyClient(opts)
  const room = await chooseRoom(await client.listRooms(), selector)
  if (room.id === roomId) {
    if (opts.json) {
      output.printJson({ roomId: room.id, roomName: room.name, changed: false })
      return
    }
    output.info(`Already using "${room.name}".`)
    return
  }

  useRoom(room)
  if (opts.json) {
    output.printJson({ roomId: room.id, roomName: room.name, changed: true })
    return
  }
  output.success(`Now using "${room.name}". ${roomSnapshot(await client.listDocuments(room.id))}.`)
}
