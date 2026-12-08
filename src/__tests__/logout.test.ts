import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { logoutCommand } from '../commands/dataroom/logout'
import { loadConfig, saveConfig } from '../config'

let tmp: string
let stdout: string[]
let stdoutSpy: ReturnType<typeof spyOn>
const realFetch = globalThis.fetch
const envBackup = { ...process.env }

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mage-cli-logout-'))
  process.env.XDG_CONFIG_HOME = tmp
  delete process.env.MAGE_API_KEY
  stdout = []
  stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk))
    return true
  })
})

afterEach(() => {
  stdoutSpy.mockRestore()
  globalThis.fetch = realFetch
  process.env = { ...envBackup }
  rmSync(tmp, { recursive: true, force: true })
})

test('logout clears this machine even when the minted key cannot be revoked', async () => {
  const freshJwt = `h.${Buffer.from(JSON.stringify({ exp: 9_999_999_999 })).toString('base64url')}.s`
  saveConfig({
    apiKey: 'mk_live_cli',
    apiKeyId: 'key_1',
    roomId: 'room_1',
    roomName: 'Seed Round',
    baseUrl: 'https://api.example.com',
    oauth: { accessToken: freshJwt, refreshToken: 'rt', clientId: 'c1' },
  })
  const revokes: string[] = []
  globalThis.fetch = (async (url: unknown): Promise<Response> => {
    revokes.push(String(url))
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
  }) as typeof fetch

  await logoutCommand({ json: true })

  expect(revokes).toEqual(['https://api.example.com/api/v1/api-keys/key_1/revoke'])
  expect(JSON.parse(stdout.join(''))).toEqual({
    loggedOut: true,
    hadCredentials: true,
    keyRevoked: false,
    organizations: [{ id: 'default', name: 'default', keyRevoked: false }],
  })
  const cfg = loadConfig()
  expect(cfg.organizations).toBeUndefined()
  expect(cfg.baseUrl).toBe('https://api.example.com')
})

test('logout --org revokes that organization’s key with its own session and keeps the others signed in', async () => {
  const sessionFor = (org: string) => ({
    accessToken: `h.${Buffer.from(JSON.stringify({ exp: 9_999_999_999, org_id: org })).toString('base64url')}.s`,
    refreshToken: 'rt',
    clientId: 'c1',
  })
  saveConfig({
    baseUrl: 'https://api.example.com',
    currentOrganization: 'org_examplelaw',
    organizations: {
      org_exampleco: { name: 'ExampleCo', apiKey: 'mk_live_a', apiKeyId: 'key_a', oauth: sessionFor('org_exampleco') },
      org_examplelaw: { name: 'ExampleLaw LLP', apiKey: 'mk_live_b', apiKeyId: 'key_b', oauth: sessionFor('org_examplelaw') },
    },
  })
  const revokes: string[] = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    revokes.push(`${String(url)} ${(init?.headers as Record<string, string>).Authorization}`)
    return new Response(null, { status: 204 })
  }) as typeof fetch

  await logoutCommand({ json: true, org: 'examplelaw llp' })

  expect(revokes).toEqual([
    `https://api.example.com/api/v1/api-keys/key_b/revoke Bearer ${sessionFor('org_examplelaw').accessToken}`,
  ])
  expect(JSON.parse(stdout.join(''))).toMatchObject({ keyRevoked: true })
  const cfg = loadConfig()
  expect(Object.keys(cfg.organizations ?? {})).toEqual(['org_exampleco'])
  expect(cfg.currentOrganization).toBe('org_exampleco')

  await expect(logoutCommand({ json: true, org: 'Series A Partners' })).rejects.toThrow(
    'It is signed in to:\n  org_exampleco  ExampleCo',
  )
})
