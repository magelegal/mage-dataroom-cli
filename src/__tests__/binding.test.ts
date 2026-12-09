import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chooseRoom, mintCliKey } from '../binding'
import type { Room } from '../client'
import { MageClient } from '../client'
import { currentOrganization, loadConfig, saveConfig } from '../config'
import type { SignedInSession } from '../session'

function room(overrides: Partial<Room>): Room {
  return { id: 'room_a', name: 'Seed Round', documentCount: 3, ...overrides }
}

const ROOMS = [room({}), room({ id: 'room_b', name: 'Series A' })]

test('chooseRoom matches an exact id, then a case-insensitive exact name', async () => {
  expect((await chooseRoom(ROOMS, 'room_b')).name).toBe('Series A')
  expect((await chooseRoom(ROOMS, 'series a')).id).toBe('room_b')
})

test('chooseRoom rejects an unknown selector, an ambiguous name, and an empty org', async () => {
  await expect(chooseRoom(ROOMS, 'Bridge')).rejects.toThrow('No deal matches "Bridge"')
  const dupes = [...ROOMS, room({ id: 'room_c', name: 'series a' })]
  await expect(chooseRoom(dupes, 'Series A')).rejects.toThrow('Several deals are named')
  await expect(chooseRoom([], undefined)).rejects.toThrow('no deals yet')
})

test('chooseRoom auto-picks the only room without prompting', async () => {
  expect((await chooseRoom([ROOMS[0]!], undefined)).id).toBe('room_a')
})

let tmp: string
let requests: Array<{ url: string; body?: string }>
let mintResponse: () => Response
const realFetch = globalThis.fetch
const envBackup = { ...process.env }

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mage-cli-bind-'))
  process.env.XDG_CONFIG_HOME = tmp
  requests = []
  mintResponse = () =>
    new Response(
      JSON.stringify({ id: 'key_new', name: 'CLI — host', keyPrefix: 'mk_live_ab', key: 'mk_live_new' }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    )
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    const request = { url: String(url), body: (init as { body?: string }).body }
    requests.push(request)
    if (request.url.endsWith('/revoke')) return new Response('{"ok":true}', { status: 200 })
    return mintResponse()
  }) as typeof fetch
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  globalThis.fetch = realFetch
  process.env = { ...envBackup }
})

const bearer = () => new MageClient('https://api.example.com', { kind: 'bearer', token: 'jwt' })

const SESSION: SignedInSession = {
  accessToken: 'at',
  refreshToken: 'rt',
  clientId: 'c1',
  organizationId: 'org_exampleco',
  organizationName: 'ExampleCo',
}

test('mintCliKey makes a key, retires the CLI-made key an earlier version stored, and forgets the old deal', async () => {
  saveConfig({ apiKey: 'mk_live_old', apiKeyId: 'key_old', roomId: 'room_old', baseUrl: 'https://api.example.com' })

  const minted = await mintCliKey(bearer(), 'https://api.example.com', SESSION)

  expect(minted.key).toBe('mk_live_new')
  expect(requests[0]!.url).toBe('https://api.example.com/api/v1/api-keys')
  expect(JSON.parse(requests[0]!.body!)).toMatchObject({ access: ['download', 'organize', 'import'] })
  expect(requests.slice(1).map((r) => r.url)).toEqual([
    'https://api.example.com/api/v1/cli/context',
    'https://api.example.com/api/v1/api-keys/key_old/revoke',
  ])
  const cfg = loadConfig()
  expect(cfg.currentOrganization).toBe('org_exampleco')
  expect(cfg.organizations).toEqual({
    org_exampleco: {
      name: 'ExampleCo',
      apiKey: 'mk_live_new',
      apiKeyId: 'key_new',
      oauth: { accessToken: 'at', refreshToken: 'rt', clientId: 'c1' },
    },
  })
})

test('mintCliKey never revokes a hand-made key, nor one made on another server, and survives a failed revoke', async () => {
  saveConfig({ apiKey: 'mk_live_manual', baseUrl: 'https://api.example.com' })
  await mintCliKey(bearer(), 'https://api.example.com', SESSION)
  saveConfig({ apiKey: 'mk_live_old', apiKeyId: 'key_old', baseUrl: 'https://old.example.com' })
  await mintCliKey(bearer(), 'https://api.example.com', SESSION)
  expect(requests.some((r) => r.url.includes('/revoke'))).toBe(false)

  saveConfig({ apiKey: 'mk_live_cli', apiKeyId: 'key_x', baseUrl: 'https://api.example.com' })
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).endsWith('/revoke')) return new Response('{"detail":"API key not found"}', { status: 404 })
    return mintResponse()
  }) as typeof fetch
  await mintCliKey(bearer(), 'https://api.example.com', SESSION)
  expect(currentOrganization(loadConfig())?.org.apiKey).toBe('mk_live_new')
})
