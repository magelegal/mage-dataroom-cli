import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loginCommand } from '../commands/dataroom/login'
import { useCommand } from '../commands/dataroom/use'
import { currentOrganization, loadConfig, resolveSettings, saveConfig } from '../config'

let tmp: string
let requests: string[]
let projects: Array<{ id: string; name: string; documentCount: number }>
let keyOrganization: { organizationId?: string; organizationName?: string }
const realFetch = globalThis.fetch
const envBackup = { ...process.env }

function keyedApi(url: unknown, init?: unknown): Response {
  const u = String(url)
  requests.push(`${(init as { method?: string } | undefined)?.method ?? 'GET'} ${u}`)
  if (u.endsWith('/cli/context')) {
    return Response.json({ keyName: 'CI uploader', email: 'founder@example.com', access: ['view', 'organize'], ...keyOrganization })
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
  keyOrganization = {}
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
  expect(resolveSettings()).toMatchObject({ apiKey: 'mk_live_pasted', roomId: 'room_1', roomName: 'Seed Round' })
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

  const cfg = resolveSettings()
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

  const cfg = resolveSettings()
  expect(cfg.apiKey).toBe('mk_live_pasted')
  expect(cfg.apiKeyId).toBeUndefined()
  expect(cfg.oauth).toBeUndefined()
})

test('MAGE_API_KEY forces the key path — no browser flow starts', async () => {
  process.env.MAGE_API_KEY = 'mk_live_env'

  await loginCommand(undefined, { apiUrl: 'https://api.example.com', json: true })

  expect(requests.some((r) => r.includes('/authorize/device'))).toBe(false)
  expect(requests[0]).toContain('/cli/context')
  expect(currentOrganization(loadConfig())?.org.apiKey).toBe('mk_live_env')
})

test('signing in to a second organization keeps the first, and commands then run in the second', async () => {
  const organizationOf: Record<string, { organizationId: string; organizationName: string }> = {
    mk_live_exampleco: { organizationId: 'org_exampleco', organizationName: 'ExampleCo' },
    mk_live_examplelaw: { organizationId: 'org_examplelaw', organizationName: 'ExampleLaw LLP' },
  }
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/cli/context')) {
      const key = (init?.headers as Record<string, string>)['X-API-Key']!
      return Response.json({ keyName: 'CLI', email: 'founder@example.com', access: ['view'], ...organizationOf[key] })
    }
    return keyedApi(url, init)
  }) as typeof fetch

  await loginCommand('mk_live_exampleco', { apiUrl: 'https://api.example.com', json: true })
  await loginCommand('mk_live_examplelaw', { apiUrl: 'https://api.example.com', json: true })

  const settings = resolveSettings()
  expect(settings).toMatchObject({ apiKey: 'mk_live_examplelaw', organizationName: 'ExampleLaw LLP', roomId: 'room_1' })
  expect(settings.organizations?.map((o) => [o.name, o.apiKey])).toEqual([
    ['ExampleCo', 'mk_live_exampleco'],
    ['ExampleLaw LLP', 'mk_live_examplelaw'],
  ])
})

test('browser login asks for a key that can import from connected sources, and signs in without it where the server refuses that', async () => {
  process.env.MAGE_OAUTH_CLIENT_ID = 'client_test'
  projects = []
  const jwt = `h.${Buffer.from(JSON.stringify({ exp: 9_999_999_999 })).toString('base64url')}.s`
  const asked: string[][] = []
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    const u = String(url)
    if (u.endsWith('/authorize/device')) {
      return Response.json({ device_code: 'dev', user_code: 'CODE', verification_uri: 'https://auth.example.com/device', expires_in: 60, interval: 0 })
    }
    if (u.endsWith('/user_management/authenticate')) {
      return Response.json({ access_token: jwt, refresh_token: 'rt', user: { email: 'founder@example.com' } })
    }
    if (u.endsWith('/api/v1/api-keys')) {
      const { access, idempotencyKey } = JSON.parse(String((init as RequestInit).body)) as {
        access: string[]
        idempotencyKey?: string
      }
      if (!idempotencyKey) {
        return Response.json({ detail: [{ type: 'missing', loc: ['body', 'idempotencyKey'] }] }, { status: 422 })
      }
      asked.push(access)
      if (access.includes('import')) {
        return Response.json({ detail: "API keys can't import from connected sources yet." }, { status: 403 })
      }
      return Response.json({ id: 'key_new', name: 'CLI — host', keyPrefix: 'mk_live_ab', key: 'mk_live_new' }, { status: 201 })
    }
    return keyedApi(url, init)
  }) as typeof fetch

  await loginCommand(undefined, { apiUrl: 'https://api.example.com', json: true, noBrowser: true })

  expect(asked).toEqual([
    ['download', 'organize', 'import'],
    ['download', 'organize'],
  ])
  expect(resolveSettings()).toMatchObject({ apiKey: 'mk_live_new', apiKeyId: 'key_new' })
}, 10_000)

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
  const cfg = resolveSettings()
  expect(cfg).toMatchObject({ apiKey: 'mk_live_new', apiKeyId: 'key_new', baseUrl: 'https://api.example.com' })
  expect(cfg.roomId).toBeUndefined()
}, 10_000)

test('a pasted key and a browser login for the same organization share its one entry, and another organization stays', async () => {
  process.env.MAGE_OAUTH_CLIENT_ID = 'client_test'
  const jwt = `h.${Buffer.from(JSON.stringify({ exp: 9_999_999_999, org_id: 'org_exampleco' })).toString('base64url')}.s`
  const organizationOf: Record<string, { organizationId: string; organizationName: string }> = {
    mk_live_pasted: { organizationId: 'org_exampleco', organizationName: 'ExampleCo' },
    mk_live_new: { organizationId: 'org_exampleco', organizationName: 'ExampleCo' },
    mk_live_law: { organizationId: 'org_examplelaw', organizationName: 'ExampleLaw LLP' },
  }
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/authorize/device')) {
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
      return Response.json({ access_token: jwt, refresh_token: 'rt', user: { email: 'founder@example.com' } })
    }
    if (u.endsWith('/api/v1/api-keys')) {
      return Response.json({ id: 'key_new', name: 'CLI — host', keyPrefix: 'mk_live_ab', key: 'mk_live_new' }, { status: 201 })
    }
    keyOrganization = organizationOf[(init?.headers as Record<string, string>)['X-API-Key']!] ?? {}
    return keyedApi(url, init)
  }) as typeof fetch

  await loginCommand('mk_live_law', { apiUrl: 'https://api.example.com', json: true })
  await loginCommand('mk_live_pasted', { apiUrl: 'https://api.example.com', json: true })
  await loginCommand(undefined, { apiUrl: 'https://api.example.com', json: true, noBrowser: true })

  const cfg = loadConfig()
  expect(cfg.currentOrganization).toBe('org_exampleco')
  expect(Object.entries(cfg.organizations ?? {}).map(([id, org]) => [id, org.name, org.apiKey, org.apiKeyId])).toEqual([
    ['org_examplelaw', 'ExampleLaw LLP', 'mk_live_law', undefined],
    ['org_exampleco', 'ExampleCo', 'mk_live_new', 'key_new'],
  ])
}, 10_000)

test('`mage use --org` switches organization and can pick a deal there, bare `mage use` names the deal in use and its id, and an unknown organization lists the stored ones', async () => {
  saveConfig({
    baseUrl: 'https://api.example.com',
    currentOrganization: 'org_exampleco',
    organizations: {
      org_exampleco: { name: 'ExampleCo', apiKey: 'mk_live_a', roomId: 'room_1', roomName: 'Seed Round' },
      org_examplelaw: { name: 'ExampleLaw LLP', apiKey: 'mk_live_b' },
    },
  })
  const keysAsked: string[] = []
  projects = [{ id: 'room_2', name: 'Series A', documentCount: 3 }]
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    keysAsked.push((init?.headers as Record<string, string>)['X-API-Key']!)
    return keyedApi(url, init)
  }) as typeof fetch

  await useCommand('series a', { apiUrl: 'https://api.example.com', json: true, org: 'ExampleLaw LLP' })

  expect(keysAsked[0]).toBe('mk_live_b')
  expect(resolveSettings()).toMatchObject({ organizationName: 'ExampleLaw LLP', apiKey: 'mk_live_b', roomId: 'room_2', roomName: 'Series A' })

  await useCommand(undefined, { apiUrl: 'https://api.example.com', json: true, org: 'org_exampleco' })
  expect(resolveSettings()).toMatchObject({ organizationName: 'ExampleCo', apiKey: 'mk_live_a', roomId: 'room_1' })

  const shown: string[] = []
  const realWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string) => {
    shown.push(String(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    await useCommand(undefined, { apiUrl: 'https://api.example.com', json: true })
  } finally {
    process.stdout.write = realWrite
  }
  expect(JSON.parse(shown.join(''))).toEqual({ roomId: 'room_1', roomName: 'Seed Round' })

  await expect(useCommand('Seed Round', { json: true, org: 'ExampleFund' })).rejects.toThrow(
    'This computer isn\'t signed in to an organization called "ExampleFund". It is signed in to:\n  org_exampleco  ExampleCo\n  org_examplelaw  ExampleLaw LLP',
  )
})
