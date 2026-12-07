import { chooseRoom, roomSnapshot, useRoom } from '../../binding'
import { MageClient } from '../../client'
import { resolveSettings } from '../../config'
import { CliError, SIGN_IN_AGAIN } from '../../context'
import * as output from '../../output'

/** A client on this machine's API key, or a clear "log in first". */
export function keyClient(opts: { apiUrl?: string }): { client: MageClient; roomId?: string } {
  const settings = resolveSettings(opts)
  if (!settings.apiKey) {
    throw new CliError(settings.signedInBeforeMove ? SIGN_IN_AGAIN : 'Not logged in. Run `mage login`.')
  }
  return { client: new MageClient(settings.baseUrl, settings.apiKey), roomId: settings.roomId }
}

/** Point this machine's uploads at another of your deals. */
export async function useCommand(selector: string, opts: { apiUrl?: string; json?: boolean }): Promise<void> {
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
