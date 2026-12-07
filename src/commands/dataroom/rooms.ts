import { NO_ROOMS_YET, roomLines } from '../../binding'
import * as output from '../../output'
import { keyClient } from './use'

/** List every deal this machine's key can open, marking the one in use. */
export async function roomsCommand(opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  const { client, roomId } = keyClient(opts)
  const rooms = await client.listRooms()

  if (opts.json) {
    output.printJson(rooms)
    return
  }
  if (rooms.length === 0) {
    output.info(NO_ROOMS_YET)
    return
  }
  output.out(roomLines(rooms, roomId))
  if (roomId) output.info('\n* = the deal this machine uploads into. Switch with `mage use <deal>`.')
}
