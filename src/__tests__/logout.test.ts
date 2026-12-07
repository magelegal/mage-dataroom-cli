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
  expect(JSON.parse(stdout.join(''))).toEqual({ loggedOut: true, hadCredentials: true, keyRevoked: false })
  const cfg = loadConfig()
  expect(cfg.apiKey).toBeUndefined()
  expect(cfg.oauth).toBeUndefined()
  expect(cfg.baseUrl).toBe('https://api.example.com')
})
