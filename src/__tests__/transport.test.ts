import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, MageClient } from '../client'
import {
  bothRoadsFailedMessage,
  isRelayPinned,
  resetRelayPin,
  setRetryPause,
  uploadFile,
  uploadFileDirect,
} from '../commands/dataroom/transport'

const API = 'https://api.example.com'
const STORAGE = 'https://storage.example'

interface Call {
  url: string
  method?: string
  body?: unknown
}

let calls: Call[]
let routes: Array<[string, (call: Call) => Response | Promise<Response>]>
const realFetch = globalThis.fetch

let dir: string
let filePath: string
let pauses: number[]
const FILE_CONTENT = Buffer.from('0123456789')

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function plan(overrides: { totalParts?: number; presignedUrls?: Record<string, string> } = {}) {
  return {
    upload_id: 'u1',
    chunk_size: 4,
    total_parts: overrides.totalParts ?? 3,
    presigned_urls: overrides.presignedUrls ?? {
      '1': `${STORAGE}/part/1`,
      '2': `${STORAGE}/part/2`,
      '3': `${STORAGE}/part/3`,
    },
    transfer_mode: 'multipart',
  }
}

beforeEach(() => {
  resetRelayPin()
  pauses = []
  setRetryPause(async (ms) => {
    pauses.push(ms)
  })
  calls = []
  routes = []
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const call: Call = { url: String(url), method: init?.method, body: init?.body }
    calls.push(call)
    for (const [match, handler] of routes) {
      if (call.url.includes(match)) return handler(call)
    }
    throw new Error(`unrouted fetch: ${call.url}`)
  }) as typeof fetch
  dir = mkdtempSync(join(tmpdir(), 'mage-transport-'))
  filePath = join(dir, 'x.pdf')
  writeFileSync(filePath, FILE_CONTENT)
})

afterEach(() => {
  globalThis.fetch = realFetch
  resetRelayPin()
  setRetryPause()
  rmSync(dir, { recursive: true, force: true })
})

const item = () => ({ absPath: filePath, filename: 'x.pdf', folderPath: 'Legal' })

test('uploadFileDirect names the folder at initiate, slices per the plan, strips ETag quotes, and completes', async () => {
  const putBodies: Buffer[] = []
  routes = [
    ['/uploads/multipart/initiate', () => json(plan())],
    [
      `${STORAGE}/part/`,
      (call) => {
        putBodies.push(Buffer.from(call.body as Uint8Array))
        return new Response(null, { status: 200, headers: { etag: `"etag-${putBodies.length}"` } })
      },
    ],
    ['/uploads/multipart/u1/complete', () => json({ document_id: 'd1', status: 'processing' })],
  ]
  const client = new MageClient(API, 'k')

  const doc = await uploadFileDirect(client, 'room1', item())

  expect(doc.id).toBe('d1')
  expect(putBodies.map((b) => b.toString())).toEqual(['0123', '4567', '89'])
  const complete = calls.find((c) => c.url.includes('/complete'))!
  expect(JSON.parse(complete.body as string)).toEqual({
    parts: [
      { partNumber: 1, etag: 'etag-1' },
      { partNumber: 2, etag: 'etag-2' },
      { partNumber: 3, etag: 'etag-3' },
    ],
  })
  const initiate = calls.find((c) => c.url.includes('/uploads/multipart/initiate'))!
  expect(initiate.url).toBe(`${API}/api/v1/uploads/multipart/initiate?project_id=room1`)
  expect(JSON.parse(initiate.body as string).folderPath).toBe('Legal')
})

test('an expired part URL re-signs and retries instead of failing the file', async () => {
  let firstPut = true
  routes = [
    ['/uploads/multipart/initiate', () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/stale` } }))],
    [
      `${STORAGE}/part/stale`,
      () => {
        firstPut = false
        return new Response(null, { status: 403 })
      },
    ],
    [`${STORAGE}/part/fresh`, () => new Response(null, { status: 200, headers: { etag: '"e1"' } })],
    ['/sign-part', () => json({ presigned_url: `${STORAGE}/part/fresh` })],
    ['/uploads/multipart/u1/complete', () => json({ document_id: 'd1', status: 'processing' })],
  ]
  const client = new MageClient(API, 'k')

  const doc = await uploadFileDirect(client, 'room1', item())

  expect(doc.id).toBe('d1')
  expect(firstPut).toBe(false)
  expect(calls.some((c) => c.url.includes('/sign-part'))).toBe(true)
  expect(calls.some((c) => c.url.includes('/uploads/multipart/u1/part/'))).toBe(false)
  expect(isRelayPinned()).toBe(false)
  expect(pauses).toEqual([])
})

test('a part whose storage PUT gets no response is relayed through the API, and the run pins', async () => {
  const relayed: Array<{ url: string; body: string }> = []
  routes = [
    ['/uploads/multipart/initiate', () => json(plan())],
    [
      `${STORAGE}/part/`,
      () => {
        throw new TypeError('fetch failed')
      },
    ],
    [
      '/uploads/multipart/u1/part/',
      (call) => {
        relayed.push({ url: call.url, body: Buffer.from(call.body as Uint8Array).toString() })
        return new Response(null, { status: 200, headers: { etag: `"relay-${relayed.length}"` } })
      },
    ],
    ['/uploads/multipart/u1/complete', () => json({ document_id: 'd1', status: 'processing' })],
  ]
  const client = new MageClient(API, 'k')

  const doc = await uploadFile(client, 'room1', item())

  expect(doc.id).toBe('d1')
  expect(isRelayPinned()).toBe(true)
  expect(calls.filter((c) => c.url.startsWith(STORAGE)).map((c) => c.url)).toEqual([
    `${STORAGE}/part/1`,
  ])
  expect(relayed).toEqual([
    { url: `${API}/api/v1/uploads/multipart/u1/part/1?project_id=room1`, body: '0123' },
    { url: `${API}/api/v1/uploads/multipart/u1/part/2?project_id=room1`, body: '4567' },
    { url: `${API}/api/v1/uploads/multipart/u1/part/3?project_id=room1`, body: '89' },
  ])
  const complete = calls.find((c) => c.url.includes('/complete'))!
  expect(JSON.parse(complete.body as string).parts).toEqual([
    { partNumber: 1, etag: 'relay-1' },
    { partNumber: 2, etag: 'relay-2' },
    { partNumber: 3, etag: 'relay-3' },
  ])
})

test('a relayed part that also gets no response unpins and tries storage again', async () => {
  let relayAttempts = 0
  routes = [
    ['/uploads/multipart/initiate', () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/1` } }))],
    [
      `${STORAGE}/part/1`,
      () => {
        if (calls.filter((c) => c.url.startsWith(STORAGE)).length === 1) {
          throw new TypeError('fetch failed')
        }
        return new Response(null, { status: 200, headers: { etag: '"direct-1"' } })
      },
    ],
    [
      '/uploads/multipart/u1/part/',
      () => {
        relayAttempts += 1
        throw new TypeError('fetch failed')
      },
    ],
    ['/uploads/multipart/u1/complete', () => json({ document_id: 'd1', status: 'processing' })],
  ]
  const client = new MageClient(API, 'k')

  const doc = await uploadFile(client, 'room1', item())

  expect(doc.id).toBe('d1')
  expect(relayAttempts).toBe(1)
  expect(isRelayPinned()).toBe(false)
})

test('an API-side failure propagates', async () => {
  routes = [['/uploads/multipart/initiate', () => json({ detail: 'File size exceeds the limit' }, 422)]]
  const client = new MageClient(API, 'k')

  try {
    await uploadFile(client, 'room1', item())
    throw new Error('expected a rejection')
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(422)
  }
  expect(calls).toHaveLength(1)
})

test('a relay the API refuses fails the file with the API verdict', async () => {
  routes = [
    ['/uploads/multipart/initiate', () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/1` } }))],
    [
      `${STORAGE}/part/1`,
      () => {
        throw new TypeError('fetch failed')
      },
    ],
    ['/uploads/multipart/u1/part/', () => json({ detail: 'Upload session is gone' }, 410)],
  ]
  const client = new MageClient(API, 'k')

  try {
    await uploadFile(client, 'room1', item())
    throw new Error('expected a rejection')
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(410)
  }
})

test('exhausted part retries fail the file with the last storage verdict', async () => {
  routes = [
    ['/uploads/multipart/initiate', () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/1` } }))],
    [`${STORAGE}/part/1`, () => new Response(null, { status: 500 })],
  ]
  const client = new MageClient(API, 'k')

  await expect(uploadFileDirect(client, 'room1', item())).rejects.toThrow(
    'storage rejected part 1 (HTTP 500)',
  )
  expect(pauses).toEqual([500, 1000])
})

function refused(): TypeError {
  const cause = Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:443'), { code: 'ECONNREFUSED' })
  return new TypeError('fetch failed', { cause })
}

test('when storage and the relay both get no response, the file fails in plain words', async () => {
  routes = [
    ['/uploads/multipart/initiate', () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/1` } }))],
    [
      `${STORAGE}/part/1`,
      () => {
        throw new TypeError('fetch failed')
      },
    ],
    [
      '/uploads/multipart/u1/part/',
      () => {
        throw refused()
      },
    ],
  ]
  const client = new MageClient(API, 'k')

  let message = ''
  try {
    await uploadFile(client, 'room1', item())
    throw new Error('expected a rejection')
  } catch (err) {
    message = (err as Error).message
  }

  expect(message).toBe(bothRoadsFailedMessage('connect ECONNREFUSED 192.0.2.1:443'))
  expect(message).toContain('run the same upload again')
  expect(message).not.toContain('fetch failed')
  expect(calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual([
    `${STORAGE}/part/1`,
    `${API}/api/v1/uploads/multipart/u1/part/1?project_id=room1`,
    `${STORAGE}/part/1`,
  ])
  expect(pauses).toEqual([500])
  expect(calls.some((c) => c.url.includes('/complete'))).toBe(false)
})

test('a storage answer outlives a later try that got no response at all', async () => {
  let storageCalls = 0
  routes = [
    [
      '/uploads/multipart/initiate',
      () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/1` } })),
    ],
    [
      `${STORAGE}/part/1`,
      () => {
        storageCalls += 1
        if (storageCalls < 3) return new Response(null, { status: 500 })
        throw new TypeError('fetch failed')
      },
    ],
  ]
  const client = new MageClient(API, 'k')

  await expect(uploadFile(client, 'room1', item())).rejects.toThrow('storage rejected part 1 (HTTP 500)')
  expect(storageCalls).toBe(3)
  expect(pauses).toEqual([500, 1000])
})

test('a relay server error that never clears fails with the relay sentence', async () => {
  routes = [
    [
      '/uploads/multipart/initiate',
      () => json(plan({ totalParts: 1, presignedUrls: { '1': `${STORAGE}/part/1` } })),
    ],
    [
      `${STORAGE}/part/1`,
      () => {
        throw new TypeError('fetch failed')
      },
    ],
    ['/uploads/multipart/u1/part/', () => json({ detail: 'The relay is busy. Try again soon.' }, 503)],
  ]
  const client = new MageClient(API, 'k')

  await expect(uploadFile(client, 'room1', item())).rejects.toThrow('The relay is busy. Try again soon.')
  expect(pauses).toEqual([500])
})

test('an empty file fails with a clear message before any request', async () => {
  writeFileSync(filePath, '')
  const client = new MageClient(API, 'k')

  expect(uploadFile(client, 'room1', item())).rejects.toThrow('x.pdf is empty.')
  expect(calls).toHaveLength(0)
})
