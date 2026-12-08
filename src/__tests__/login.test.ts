import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginCommand } from '../commands/dataroom/login'
import { loadConfig, resolveSettings, saveConfig } from '../config'

let tmp: string
let requests: string[]
let projects: Array<{ id: string; name: string; documentCount: number }>
const realFetch = globalThis.fetch
const envBackup = { ...process.env }

function keyedApi(url: unknown, init?: unknown): Response {
  const u = String(url)
  requests.push(`${(init as { method?: string } | undefined)?.method ?? 'GET'} ${u}`)
  if (u.endsWith('/cli/context')) {
    return Response.json({ keyName: 'CI uploader', email: 'founder@example.com', access: ['view', 'organize'] })
  }
  if (u.includes('/projects?')) return Response.json({ projects, total: projects.length })
  if (u.includes('/documents?')) return Response.json({ documents: [], has_more: false })
  throw new Error(`unexpected request: ${u}`)
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mage-cli-login-'))
  process.env.XDG_CONFIG_HOME = tmp
  delete process.env.MAGE_API_KEY
  delete process.env.MAGE_ROOM_ID
  delete process.env.MAGE_API_URL
  requests = []
  projects = [{ id: 'room_1', name: 'Seed Round', documentCount: 0 }]
  globalThis.fetch = (async (url: unknown, init: unknown) => keyedApi(url, init)) as typeof fetch
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
  globalThis.fetch = realFetch
  process.env = { ...envBackup }
})

test('key login checks the key against the diligence API and uses the only deal', async () => {
  await loginCommand('mk_live_pasted', { apiUrl: 'https://api.example.com', json: true })

  expect(requests[0]).toBe('GET https://api.example.com/api/v1/cli/context')
  expect(loadConfig()).toMatchObject({ apiKey: 'mk_live_pasted', roomId: 'room_1', roomName: 'Seed Round' })
})

test('with no --api-url the CLI talks to the Mage API, not the retired data room host', () => {
  expect(resolveSettings().baseUrl).toBe('https://api.magelegal.com')
})

test('a login saved by an older CLI against the retired host is set aside, and the user is told to sign in again', () => {
  saveConfig({
    apiKey: 'mk_live_old',
    apiKeyId: 'key_old',
    roomId: 'room_old',
    roomName: 'Seed Round',
    baseUrl: 'https://api-dataroom.example.com',
    oauth: { accessToken: 'at', refreshToken: 'rt', clientId: 'c1' },
  })

  const settings = resolveSettings()

  expect(settings.signedInBeforeMove).toBe(true)
  expect(settings.baseUrl).toBe('https://api.magelegal.com')
  expect(settings.apiKey).toBeUndefined()
  expect(settings.roomId).toBeUndefined()
  expect(settings.oauth).toBeUndefined()
})

test('key login with several deals and no terminal stores the key and asks for `mage use`', async () => {
  projects = [
    { id: 'room_1', name: 'Seed Round', documentCount: 0 },
    { id: 'room_2', name: 'Series A', documentCount: 3 },
  ]

  await loginCommand('mk_live_pasted', { apiUrl: 'https://api.example.com', json: true })

  const cfg = loadConfig()
  expect(cfg.apiKey).toBe('mk_live_pasted')
  expect(cfg.roomId).toBeUndefined()
})

test('key login replaces a previous browser login wholesale (no stale session or key id)', async () => {
  saveConfig({
    apiKey: 'mk_live_cli_minted',
    apiKeyId: 'key_1',
    oauth: { accessToken: 'at', refreshToken: 'rt', clientId: 'c1' },
  })

  await loginCommand('mk_live_pasted', { apiUrl: 'https://api.example.com', json: true })

  const cfg = loadConfig()
  expect(cfg.apiKey).toBe('mk_live_pasted')
  expect(cfg.apiKeyId).toBeUndefined()
  expect(cfg.oauth).toBeUndefined()
})

test('MAGE_API_KEY forces the key path — no browser flow starts', async () => {
  process.env.MAGE_API_KEY = 'mk_live_env'

  await loginCommand(undefined, { apiUrl: 'https://api.example.com', json: true })

  expect(requests.some((r) => r.includes('/authorize/device'))).toBe(false)
  expect(requests[0]).toContain('/cli/context')
  expect(loadConfig().apiKey).toBe('mk_live_env')
})

test('browser login makes the CLI its own key and, with no deals, stores it and creates nothing', async () => {
  process.env.MAGE_OAUTH_CLIENT_ID = 'client_test'
  projects = []
  const jwt = `h.${Buffer.from(JSON.stringify({ exp: 9_999_999_999 })).toString('base64url')}.s`
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    const u = String(url)
    if (u.endsWith('/authorize/device')) {
      requests.push(`POST ${u}`)
      return Response.json({
        device_code: 'dev',
        user_code: 'CODE',
        verification_uri: 'https://auth.example.com/device',
        verification_uri_complete: 'https://auth.example.com/device?user_code=CODE',
        expires_in: 60,
        interval: 0,
      })
    }
    if (u.endsWith('/user_management/authenticate')) {
      requests.push(`POST ${u}`)
      return Response.json({ access_token: jwt, refresh_token: 'rt', user: { email: 'founder@example.com' } })
    }
    if (u.endsWith('/api/v1/api-keys')) {
      requests.push(`POST ${u}`)
      const body = JSON.parse(String((init as RequestInit | undefined)?.body ?? '{}'))
      if (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey) {
        return Response.json({ detail: [{ type: 'missing', loc: ['body', 'idempotencyKey'] }] }, { status: 422 })
      }
      return Response.json(
        { id: 'key_new', name: 'CLI — host', keyPrefix: 'mk_live_ab', access: ['view', 'download', 'organize'], key: 'mk_live_new' },
        { status: 201 },
      )
    }
    return keyedApi(url, init)
  }) as typeof fetch

  await loginCommand(undefined, { apiUrl: 'https://api.example.com', json: true, noBrowser: true })

  expect(requests).toContain('POST https://api.example.com/api/v1/api-keys')
  expect(requests.some((r) => r.startsWith('POST') && r.includes('/projects'))).toBe(false)
  const cfg = loadConfig()
  expect(cfg).toMatchObject({ apiKey: 'mk_live_new', apiKeyId: 'key_new', baseUrl: 'https://api.example.com' })
  expect(cfg.roomId).toBeUndefined()
}, 10_000)
