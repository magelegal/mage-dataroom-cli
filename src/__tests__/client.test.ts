import { afterEach, beforeEach, expect, test } from 'bun:test'
import { ARCHIVE_TOO_LARGE, ApiError, MageClient, fetchAuthConfig } from '../client'

interface Call {
  url: string
  init: { method?: string; headers?: Record<string, string>; body?: unknown }
}

let calls: Call[]
let responder: () => Response
const realFetch = globalThis.fetch

beforeEach(() => {
  calls = []
  responder = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as Call['init'] })
    return responder()
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

test('listDocuments reads the deal data room documents with the X-API-Key header', async () => {
  responder = () =>
    new Response(
      JSON.stringify({
        documents: [
          { id: 'd1', name: 'a.pdf', status: 'completed', folder_path: 'Corporate', vault_index_number: '1.1', created_at: '2026-01-01T00:00:00Z' },
        ],
        has_more: false,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  const client = new MageClient('https://api.example.com', 'mk_live_x')

  const docs = await client.listDocuments('room1')

  expect(docs[0]).toMatchObject({ id: 'd1', folderPath: 'Corporate', indexNumber: '1.1' })
  expect(calls[0]!.url).toBe(
    'https://api.example.com/api/v1/projects/room1/documents?document_type=vault&exclude_shortcuts=true&skip=0&limit=500',
  )
  expect(calls[0]!.init.method).toBe('GET')
  expect(calls[0]!.init.headers!['X-API-Key']).toBe('mk_live_x')
})

test('a refusal that carries a code and a message says the message, never the raw JSON', async () => {
  const message =
    'Sign in to Mage in a browser and agree to the new Terms of Service, then try again.'
  responder = () =>
    new Response(JSON.stringify({ detail: { code: 'terms_required', message } }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  const client = new MageClient('https://api.example.com', 'mk_live_x')

  const refused = await client.listDocuments('room1').catch((err: unknown) => err)

  if (!(refused instanceof ApiError)) throw new Error('listDocuments did not refuse')
  expect(refused.status).toBe(403)
  expect(refused.message).toBe(message)
})

test('listDocuments follows the pages until the API says there are no more', async () => {
  let page = 0
  responder = () => {
    page += 1
    const documents = Array.from({ length: page === 1 ? 500 : 2 }, (_, i) => ({
      id: `d${page}-${i}`,
      name: 'x.pdf',
      status: 'completed',
      created_at: '2026-01-01T00:00:00Z',
    }))
    return new Response(JSON.stringify({ documents, has_more: page === 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const docs = await new MageClient('https://api.example.com', 'k').listDocuments('room1')

  expect(docs).toHaveLength(502)
  expect(calls[1]!.url).toContain('skip=500')
})

test('createFolder sends the path as a JSON body', async () => {
  let captured: Call['init'] | undefined
  globalThis.fetch = (async (_url: unknown, init: unknown) => {
    captured = init as Call['init']
    return new Response(JSON.stringify({ success: true, path: 'Legal', message: 'Folder created' }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const client = new MageClient('https://api.example.com', 'k')
  const res = await client.createFolder('room1', 'Legal')

  expect(res.path).toBe('Legal')
  expect(JSON.parse(captured!.body as string)).toEqual({ path: 'Legal' })
  expect(captured!.headers!['Content-Type']).toBe('application/json')
})

test('deleteDocument resolves on a 204 with no body', async () => {
  responder = () => new Response(null, { status: 204 })
  const client = new MageClient('https://api.example.com', 'k')

  await client.deleteDocument('d1')

  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/documents/d1')
  expect(calls[0]!.init.method).toBe('DELETE')
})

test('bearer auth sends Authorization instead of X-API-Key', async () => {
  const client = new MageClient('https://api.example.com', { kind: 'bearer', token: 'jwt-1' })

  await client.getContext()

  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/cli/context')
  expect(calls[0]!.init.headers!.Authorization).toBe('Bearer jwt-1')
  expect(calls[0]!.init.headers!['X-API-Key']).toBeUndefined()
})

test('listRooms reads the deals the key can open, a page at a time', async () => {
  responder = () =>
    new Response(JSON.stringify({ projects: [{ id: 'p1', name: 'Seed Round', documentCount: 4 }], total: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  const rooms = await new MageClient('https://api.example.com', 'k').listRooms()

  expect(rooms).toEqual([{ id: 'p1', name: 'Seed Round', documentCount: 4 }])
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/projects?skip=0&limit=100')
})

test('mintApiKey asks for a key that can download and organize; revokeApiKey hits the revoke path', async () => {
  responder = () =>
    new Response(
      JSON.stringify({ id: 'key_1', name: 'CLI — laptop', keyPrefix: 'mk_live_ab', key: 'mk_live_secret' }),
      { status: 201, headers: { 'content-type': 'application/json' } },
    )
  const client = new MageClient('https://api.example.com', { kind: 'bearer', token: 'jwt-1' })

  const minted = await client.mintApiKey('CLI — laptop', 'intent-1')
  expect(minted.key).toBe('mk_live_secret')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/api-keys')
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
    name: 'CLI — laptop',
    access: ['download', 'organize'],
    idempotencyKey: 'intent-1',
  })

  responder = () => new Response(null, { status: 204 })
  await client.revokeApiKey('key_1')
  expect(calls[1]!.url).toBe('https://api.example.com/api/v1/api-keys/key_1/revoke')
  expect(calls[1]!.init.method).toBe('POST')
})

test('fetchAuthConfig is unauthenticated and reads the camelCase clientId', async () => {
  responder = () =>
    new Response('{"clientId":"client_x"}', { status: 200, headers: { 'content-type': 'application/json' } })

  const cfg = await fetchAuthConfig('https://api.example.com')

  expect(cfg.clientId).toBe('client_x')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/cli/auth-config')
  expect(calls[0]!.init.headers!['X-API-Key']).toBeUndefined()
  expect(calls[0]!.init.headers!.Authorization).toBeUndefined()
})

test('a JSON error body becomes an ApiError carrying status + detail', async () => {
  responder = () =>
    new Response(JSON.stringify({ detail: 'Room not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  const client = new MageClient('https://api.example.com', 'k')

  try {
    await client.listDocuments('room1')
    throw new Error('expected a rejection')
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(404)
    expect((err as ApiError).detail).toBe('Room not found')
  }
})

test('a connection that never establishes reports "Could not reach"', async () => {
  responder = () => {
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
    })
  }
  const client = new MageClient('https://api.example.com', 'k')

  try {
    await client.listDocuments('room1')
    throw new Error('expected a rejection')
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).detail).toContain('Could not reach https://api.example.com')
    expect((err as ApiError).detail).toContain('ECONNREFUSED')
  }
})

test('a connection dropped mid-request does not claim the API is unreachable', async () => {
  responder = () => {
    throw new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    })
  }
  const client = new MageClient('https://api.example.com', 'k')

  try {
    await client.listDocuments('room1')
    throw new Error('expected a rejection')
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).detail).not.toContain('Could not reach')
    expect((err as ApiError).detail).toContain('interrupted')
    expect((err as ApiError).detail).toContain('https://api.example.com')
    expect((err as ApiError).detail).toContain('other side closed')
  }
})

test('initiateDocumentUpload posts the camelCase plan request and reads the plan', async () => {
  responder = () =>
    new Response(
      JSON.stringify({
        upload_id: 'u1',
        chunk_size: 5,
        total_parts: 2,
        presigned_urls: { '1': 'https://storage.example/p1', '2': 'https://storage.example/p2' },
        transfer_mode: 'multipart',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  const client = new MageClient('https://api.example.com', 'k')

  const plan = await client.initiateDocumentUpload('room1', { filename: 'x.pdf', fileSize: 10 })

  expect(plan.uploadId).toBe('u1')
  expect(plan.presignedUrls['2']).toBe('https://storage.example/p2')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/uploads/multipart/initiate?project_id=room1')
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
    filename: 'x.pdf',
    fileSize: 10,
    contentType: 'application/octet-stream',
    folderPath: null,
    documentType: 'vault',
  })
})

test('a ZIP the API would take only in pieces is refused with a way forward', async () => {
  responder = () =>
    new Response(
      JSON.stringify({ upload_id: 'u1', chunk_size: 5, total_parts: 1, presigned_urls: {}, transfer_mode: 'incremental' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  const client = new MageClient('https://api.example.com', 'k')

  await expect(client.initiateDocumentUpload('room1', { filename: 'big.zip', fileSize: 10 })).rejects.toThrow(
    ARCHIVE_TOO_LARGE,
  )
})

test('completeDocumentUpload posts the parts and reads the document id', async () => {
  responder = () =>
    new Response(JSON.stringify({ document_id: 'd2', status: 'processing' }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    })
  const client = new MageClient('https://api.example.com', 'k')

  const doc = await client.completeDocumentUpload('room1', 'u1', [{ partNumber: 1, etag: 'abc' }])

  expect(doc.id).toBe('d2')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/uploads/multipart/u1/complete?project_id=room1')
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
    parts: [{ partNumber: 1, etag: 'abc' }],
  })
})

test('signDocumentUploadPart posts the part number and reads the fresh URL', async () => {
  responder = () =>
    new Response(JSON.stringify({ presigned_url: 'https://storage.example/fresh' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  const client = new MageClient('https://api.example.com', 'k')

  const signed = await client.signDocumentUploadPart('room1', 'u1', 3)

  expect(signed.presignedUrl).toBe('https://storage.example/fresh')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/uploads/multipart/u1/sign-part?project_id=room1')
  expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ partNumber: 3 })
})

test('relayDocumentUploadPart PUTs the bytes to the upload relay route and returns the unquoted ETag', async () => {
  responder = () => new Response(null, { status: 200, headers: { etag: '"relayed-3"' } })
  const client = new MageClient('https://api.example.com', 'k')

  const etag = await client.relayDocumentUploadPart('room1', 'u1', 3, new TextEncoder().encode('abc'))

  expect(etag).toBe('relayed-3')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/uploads/multipart/u1/part/3?project_id=room1')
  expect(calls[0]!.init.method).toBe('PUT')
  expect(calls[0]!.init.headers!['X-API-Key']).toBe('k')
  expect(calls[0]!.init.headers!['Content-Type']).toBe('application/octet-stream')
})

test('getDocumentUrl mints an audited download URL for one document', async () => {
  responder = () =>
    new Response(JSON.stringify({ url: 'https://s3/presigned', filename: 'a.pdf' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  const client = new MageClient('https://api.example.com', 'mk_live_key')

  const result = await client.getDocumentUrl('doc1')
  expect(result.url).toBe('https://s3/presigned')
  expect(calls[0]!.url).toBe('https://api.example.com/api/v1/documents/doc1/download-url?intent=download')
  expect(calls[0]!.init.headers!['X-API-Key']).toBe('mk_live_key')
})

test('every call to the API names the CLI build in its User-Agent', async () => {
  const { version } = (await import('../../package.json')) as { version: string }
  const globals = globalThis as { __VERSION__?: string }
  globals.__VERSION__ = version
  try {
    responder = () =>
      new Response(JSON.stringify({ clientId: 'client_x', documents: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"e"' },
      })
    const keyed = new MageClient('https://api.example.com', 'k')
    const signedIn = new MageClient('https://api.example.com', { kind: 'bearer', token: 't' })

    await keyed.listDocuments('room1')
    await signedIn.getContext()
    await keyed.relayDocumentUploadPart('room1', 'u1', 1, new Uint8Array(1))
    await fetchAuthConfig('https://api.example.com')

    expect(calls).toHaveLength(4)
    for (const call of calls) {
      expect(call.init.headers!['User-Agent']).toBe(`@magelegal/cli/${version}`)
    }
  } finally {
    delete globals.__VERSION__
  }
})
