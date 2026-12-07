import { MageClient } from './client'
import { resolveSettings } from './config'

/** A user-facing error: printed as a clean message, no stack trace. */
export class CliError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliError'
  }
}

export const SIGN_IN_AGAIN =
  'The Mage data room now signs in through Mage. Run `mage login` to sign in again.'

export const CHOOSE_A_ROOM =
  'No deal is chosen yet. Run `mage use <deal>` (see `mage rooms`), or set MAGE_ROOM_ID for headless use.'

export interface RunContext {
  client: MageClient
  roomId: string
  roomName?: string
  baseUrl: string
}

export async function buildContext(opts: { apiUrl?: string }): Promise<RunContext> {
  const settings = resolveSettings(opts)
  if (!settings.apiKey) {
    throw new CliError(
      settings.signedInBeforeMove
        ? SIGN_IN_AGAIN
        : 'Not logged in. Run `mage login`, or set MAGE_API_KEY and MAGE_ROOM_ID for headless use.',
    )
  }
  if (!settings.roomId) throw new CliError(CHOOSE_A_ROOM)
  const client = new MageClient(settings.baseUrl, settings.apiKey)
  return { client, roomId: settings.roomId, roomName: settings.roomName, baseUrl: settings.baseUrl }
}
