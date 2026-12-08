import { hostname } from 'node:os'
import { chooseRoom, mintCliKey, NO_ROOMS_YET, roomSnapshot, useRoom, webAppUrl } from '../../binding'
import type { Room } from '../../client'
import { ApiError, MageClient } from '../../client'
import { currentOrganization, loadConfig, resolveSettings, storeOrganization, UNNAMED_ORGANIZATION } from '../../config'
import { CliError } from '../../context'
import * as output from '../../output'
import { promptHidden } from '../../prompt'
import { loginSession } from '../../session'

/**
 * Sign this machine in.
 *
 * Two paths:
 *
 *  - **Browser (primary)**: bare `mage login` runs the WorkOS device flow:
 *    approve in the browser, and the CLI makes its own API key (named
 *    `CLI — <hostname>`, listed under Settings, API keys), then you pick a deal.
 *    The key acts as you, on your deals only, until it is revoked.
 *
 *  - **Key (headless)**: `mage login <key>` (or `MAGE_API_KEY`, or `--with-key`
 *    to paste without shell history) stores a key made in Settings, API keys.
 */
export async function loginCommand(
  keyArg: string | undefined,
  opts: { apiUrl?: string; json?: boolean; room?: string; withKey?: boolean; noBrowser?: boolean; org?: string },
): Promise<void> {
  const settings = resolveSettings(opts)

  let key = (keyArg ?? process.env.MAGE_API_KEY ?? '').trim()
  if (!key && opts.withKey) key = (await promptHidden('Paste your Mage API key: ')).trim()
  if (key) return keyLogin(key, settings.baseUrl, opts)
  return browserLogin(settings, opts)
}

async function pickRoom(
  client: MageClient,
  opts: { json?: boolean; room?: string },
): Promise<{ room: Room | null; rooms: Room[] }> {
  const rooms = await client.listRooms()
  if (rooms.length === 0) return { room: null, rooms }
  if (!opts.room && rooms.length > 1 && (opts.json || !process.stdin.isTTY)) return { room: null, rooms }
  const room = await chooseRoom(rooms, opts.room)
  useRoom(room)
  return { room, rooms }
}

async function reportRoom(client: MageClient, room: Room | null, rooms: Room[]): Promise<void> {
  if (!room) {
    output.warn(rooms.length === 0 ? NO_ROOMS_YET : 'Pick a deal with `mage use <deal>` (see `mage rooms`).')
    return
  }
  const snapshot = roomSnapshot(await client.listDocuments(room.id))
  output.success(`Using "${room.name}". ${snapshot}.`)
  if (rooms.length > 1) output.info('  Switch deals any time with `mage use <deal>`.')
}

function reportOrganizations(): void {
  const cfg = loadConfig()
  const all = Object.values(cfg.organizations ?? {})
  if (all.length < 2) return
  const current = currentOrganization(cfg)
  output.info(
    `  This computer is signed in to ${all.length} organizations: ${all.map((o) => o.name).join(', ')}. ` +
      `Commands use ${current?.org.name ?? 'the last one you signed in to'}.`,
  )
}

async function keyLogin(key: string, baseUrl: string, opts: { json?: boolean; room?: string }): Promise<void> {
  const client = new MageClient(baseUrl, key)
  let ctx
  try {
    ctx = await client.getContext()
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      throw new CliError(
        `That API key was not accepted. Make one in Mage under Settings, API keys: ${webAppUrl(baseUrl)}`,
      )
    }
    throw err
  }

  const organizationId = ctx.organizationId ?? UNNAMED_ORGANIZATION
  const organization = ctx.organizationName ?? loadConfig().organizations?.[organizationId]?.name ?? organizationId
  storeOrganization(baseUrl, organizationId, { name: organization, apiKey: key })
  const { room, rooms } = await pickRoom(client, opts)

  if (opts.json) {
    output.printJson({
      method: 'apiKey',
      keyName: ctx.keyName,
      email: ctx.email,
      organizationId,
      organization,
      roomId: room?.id ?? null,
      roomName: room?.name ?? null,
      rooms: rooms.length,
    })
    return
  }
  output.success(`Logged in with the key "${ctx.keyName}"${ctx.email ? ` (${ctx.email})` : ''}.`)
  reportOrganizations()
  await reportRoom(client, room, rooms)
}

async function browserLogin(
  settings: ReturnType<typeof resolveSettings>,
  opts: { json?: boolean; room?: string; noBrowser?: boolean; org?: string },
): Promise<void> {
  const session = await loginSession(settings, {
    noBrowser: opts.noBrowser,
    organizationId: opts.org,
    persist: () => {},
  })
  const who = session.email ? ` as ${session.email}` : ''
  output.success(`Logged in${who}.`)

  const bearer = new MageClient(settings.baseUrl, { kind: 'bearer', token: session.accessToken })
  const minted = await mintCliKey(bearer, settings.baseUrl, session)
  const client = new MageClient(settings.baseUrl, minted.key)
  const { room, rooms } = await pickRoom(client, opts)

  if (opts.json) {
    const current = currentOrganization(loadConfig())
    output.printJson({
      method: 'oauth',
      email: session.email ?? null,
      keyName: minted.name,
      organizationId: current?.id ?? null,
      organization: current?.org.name ?? null,
      roomId: room?.id ?? null,
      roomName: room?.name ?? null,
      rooms: rooms.length,
    })
    return
  }
  output.info(`  The CLI made its own key ("CLI — ${hostname()}"). It works until revoked in Settings, API keys.`)
  reportOrganizations()
  await reportRoom(client, room, rooms)
  if (room) {
    output.info('')
    output.info('  Next:  mage upload ./diligence     mirror a folder into the data room')
    output.info('         mage ls                     see what’s there')
  }
}
