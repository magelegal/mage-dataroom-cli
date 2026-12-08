import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { join, resolve as resolvePath, sep } from 'node:path'
import { type DocumentSummary, MageClient, type RequestItem } from '../client'
import type { RunContext } from '../context'
import { McpServer, type McpTool } from '../mcp'
import { buildTools } from '../commands/dataroom/mcp'
import { isRelayPinned, resetRelayPin } from '../commands/dataroom/transport'

const ECHO_TOOL: McpTool = {
  name: 'echo',
  description: 'Echo the arguments back',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  handler: async (args) => ({ echoed: args.value }),
}

const FAILING_TOOL: McpTool = {
  name: 'always_fails',
  description: 'Always throws',
  inputSchema: { type: 'object', properties: {} },
  handler: async () => {
    throw new Error('the room is unreachable')
  },
}

function server(tools: McpTool[] = [ECHO_TOOL, FAILING_TOOL]): McpServer {
  return new McpServer({ name: 'test-server', version: '0.0.0' }, tools)
}

async function roundTrip(srv: McpServer, message: unknown): Promise<Record<string, unknown> | null> {
  const raw = await srv.handleLine(JSON.stringify(message))
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>)
}

test('initialize echoes a supported protocol version and advertises tools', async () => {
  const res = await roundTrip(server(), {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c', version: '1' } },
  })
  const result = res!.result as { protocolVersion: string; capabilities: { tools: object }; serverInfo: { name: string } }
  expect(result.protocolVersion).toBe('2025-03-26')
  expect(result.capabilities.tools).toBeDefined()
  expect(result.serverInfo.name).toBe('test-server')
})

test('initialize falls back to the latest version for an unknown revision', async () => {
  const res = await roundTrip(server(), {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  })
  expect((res!.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18')
})

test('notifications get no response', async () => {
  const raw = await server().handleLine(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  )
  expect(raw).toBeNull()
})

test('tools/list tells the client which data room tools only read', async () => {
  const res = await roundTrip(server(buildTools({}, async () => stubContext())), {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  })
  const tools = (res!.result as { tools: { name: string; annotations?: Record<string, boolean> }[] }).tools
  const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]))
  expect(hints.list_documents).toEqual({ readOnlyHint: true })
  expect(hints.upload_documents).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
  expect(hints.download_document?.readOnlyHint).toBe(false)
  expect(hints.list_requests).toEqual({ readOnlyHint: true })
  expect(Object.keys(hints)).toEqual([
    'list_documents',
    'upload_documents',
    'list_requests',
    'create_request',
    'respond_to_request',
    'create_folder',
    'download_document',
    'query_schema',
    'query',
  ])
  expect(hints.query_schema).toEqual({ readOnlyHint: true })
  expect(hints.query).toEqual({ readOnlyHint: true })
  expect(hints.create_request).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false })
  expect(hints.respond_to_request).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
})

const UNANSWERED = { category: 'Corporate Matters', section: 'Corporate Matters', status: 'Requested', response: null, resolution: null, documentIds: [] } as const

const REQUESTS: RequestItem[] = [
  { ...UNANSWERED, id: 'req-2', number: '1.2', title: 'Bylaws', documentIds: [] },
  { ...UNANSWERED, id: 'req-1', number: '1.1', title: 'Certificate of Incorporation', documentIds: [] },
]

test('an agent lists the Request List in order and responds to an item with a document already in the room', async () => {
  const attached: { requestId: string; documentIds: string[] }[] = []
  const tools = buildTools({}, async () =>
    stubContext({
      listRequests: async () => REQUESTS,
      attachToRequest: async (_room: string, requestId: string, documentIds: string[]) => {
        attached.push({ requestId, documentIds })
        return { ...REQUESTS.find((r) => r.id === requestId)!, status: 'Received', documentIds }
      },
    }),
  )

  const listed = (await toolByName(tools, 'list_requests').handler({})) as { items: RequestItem[] }
  expect(listed.items.map((i) => i.number)).toEqual(['1.1', '1.2'])

  const result = (await toolByName(tools, 'respond_to_request').handler({
    request: '1.2',
    documents: ['01-Corporate/Charter.pdf'],
  })) as { request: RequestItem; linked: string[] }
  expect(attached).toEqual([{ requestId: 'req-2', documentIds: ['doc-1'] }])
  expect([result.request.status, result.linked]).toEqual(['Received', ['doc-1']])

  await expect(toolByName(tools, 'respond_to_request').handler({ request: '4.4', documents: ['doc-1'] })).rejects.toThrow(
    'No request "4.4" on the Request List.',
  )
})

test('an agent adds an item to a section the list names and answers another in words', async () => {
  const created: unknown[] = []
  const answered: { id: string; text: string; markReceived: boolean }[] = []
  const tools = buildTools({}, async () =>
    stubContext({
      listRequests: async () => REQUESTS,
      createRequest: async (_room: string, item: { title: string; category: string | null }) => {
        created.push(item)
        return { ...UNANSWERED, ...item, id: 'req-3', number: '1.3', documentIds: [] }
      },
      respondToRequest: async (_room: string, item: RequestItem, response: { text: string; markReceived: boolean }) => {
        answered.push({ id: item.id, ...response })
        return { ...item, status: 'Received', response: response.text }
      },
    }),
  )

  const added = (await toolByName(tools, 'create_request').handler({ title: 'Board Minutes', section: 'Corporate Matters' })) as RequestItem
  expect(created).toEqual([{ title: 'Board Minutes', description: undefined, category: 'Corporate Matters' }])
  expect(added.number).toBe('1.3')

  const outcome = (await toolByName(tools, 'respond_to_request').handler({
    request: '1.1',
    text: 'No amendments since formation.',
    received: true,
  })) as { request: RequestItem; linked: string[] }
  expect(answered).toEqual([{ id: 'req-1', text: 'No amendments since formation.', markReceived: true }])
  expect([outcome.request.status, outcome.linked]).toEqual(['Received', []])

  await expect(toolByName(tools, 'respond_to_request').handler({ request: '1.1' })).rejects.toThrow(
    'A response needs files, documents, text, or any mix.',
  )
})

test('tools/list returns name, description, and inputSchema', async () => {
  const res = await roundTrip(server(), { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const tools = (res!.result as { tools: { name: string; inputSchema: object }[] }).tools
  expect(tools.map((t) => t.name)).toEqual(['echo', 'always_fails'])
  expect(tools[0]!.inputSchema).toBeDefined()
})

test('tools/call runs the handler and wraps the result as text content', async () => {
  const res = await roundTrip(server(), {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'echo', arguments: { value: 'hello' } },
  })
  const result = res!.result as { content: { type: string; text: string }[]; isError?: boolean }
  expect(result.isError).toBeUndefined()
  expect(JSON.parse(result.content[0]!.text)).toEqual({ echoed: 'hello' })
})

test('a throwing tool becomes an isError result, not a protocol error', async () => {
  const res = await roundTrip(server(), {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'always_fails', arguments: {} },
  })
  expect(res!.error).toBeUndefined()
  const result = res!.result as { content: { text: string }[]; isError: boolean }
  expect(result.isError).toBe(true)
  expect(result.content[0]!.text).toContain('unreachable')
})

test('unknown tool and unknown method are JSON-RPC errors', async () => {
  const unknownTool = await roundTrip(server(), {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'nope', arguments: {} },
  })
  expect((unknownTool!.error as { code: number }).code).toBe(-32602)

  const unknownMethod = await roundTrip(server(), { jsonrpc: '2.0', id: 6, method: 'resources/list' })
  expect((unknownMethod!.error as { code: number }).code).toBe(-32601)
})

test('a non-JSON line is a parse error with a null id', async () => {
  const res = await roundTrip(server(), undefined as never).catch(() => null)
  const raw = await server().handleLine('this is not json')
  const parsed = JSON.parse(raw!) as { id: null; error: { code: number } }
  expect(parsed.id).toBeNull()
  expect(parsed.error.code).toBe(-32700)
  expect(res).toBeNull()
})

const DOCS: DocumentSummary[] = [
  {
    id: 'doc-1',
    name: 'Charter.pdf',
    status: 'ready',
    processingPhase: null,
    folderPath: '01-Corporate',
    indexNumber: '1.1',
    version: 1,
    externalSource: null,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'doc-2',
    name: 'Cap Table.xlsx',
    status: 'ready',
    processingPhase: null,
    folderPath: '02-Equity',
    indexNumber: '2.1',
    version: 1,
    externalSource: null,
    createdAt: '2026-01-02T00:00:00Z',
  },
]

function stubContext(overrides: Partial<Record<string, unknown>> = {}): RunContext {
  const client = {
    listDocuments: async () => DOCS,
    createFolder: async (_room: string, folderPath: string) => ({ success: true, path: folderPath, message: '' }),
    ...overrides,
  }
  return { client, roomId: 'room-1', baseUrl: 'https://api.example.com' } as unknown as RunContext
}

function toolByName(tools: McpTool[], name: string): McpTool {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool
}

test('list_documents summarizes rows and filters by folder', async () => {
  const tools = buildTools({}, async () => stubContext())
  const all = (await toolByName(tools, 'list_documents').handler({})) as { count: number }
  expect(all.count).toBe(2)

  const scoped = (await toolByName(tools, 'list_documents').handler({ folder: '01-Corporate' })) as {
    count: number
    documents: { id: string; indexNumber: string | null }[]
  }
  expect(scoped.count).toBe(1)
  expect(scoped.documents[0]!.id).toBe('doc-1')
  expect(scoped.documents[0]!.indexNumber).toBe('1.1')
})

test('an agent reads the schema, then pages through a query, and gets a refusal back as text it can act on', async () => {
  const sent: Record<string, unknown>[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe('https://api.example.com/api/v1/query')
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    sent.push(body)
    if (body.operation === 'schema') {
      return Response.json({
        items: [{ name: 'documents', description: 'One row per document', available: true, unavailableReason: null, fields: [] }],
        total: 1,
        hasMore: false,
      })
    }
    if (JSON.stringify(body.filter).includes('$regex')) {
      return Response.json({ detail: 'Regular expressions are not allowed. Filter on exact values; distinct lists them.' }, { status: 422 })
    }
    return Response.json({ items: [{ _id: 'doc-3', project_id: 'room-1', name: 'Bylaws' }], total: 3, hasMore: false })
  }) as typeof fetch
  try {
    const srv = server(
      buildTools({}, async () => stubContext(), () => ({ client: new MageClient('https://api.example.com', 'mk_test'), roomId: 'room-1' })),
    )
    const call = async (name: string, args: Record<string, unknown>) =>
      (await roundTrip(srv, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }))!.result as {
        content: { text: string }[]
        isError?: boolean
      }

    const schema = await call('query_schema', { deals: 'all' })
    expect(JSON.parse(schema.content[0]!.text).collections[0].name).toBe('documents')

    const page = await call('query', { operation: 'find', collection: 'documents', filter: { name: 'Bylaws' }, skip: 2, limit: 2 })
    expect(JSON.parse(page.content[0]!.text)).toEqual({
      total: 3,
      hasMore: false,
      skip: 2,
      items: [{ _id: 'doc-3', project_id: 'room-1', name: 'Bylaws' }],
    })
    expect(sent[1]).toEqual({
      operation: 'find',
      deals: ['room-1'],
      collection: 'documents',
      filter: { name: 'Bylaws' },
      skip: 2,
      limit: 2,
    })

    const refused = await call('query', { operation: 'find', collection: 'documents', filter: { name: { $regex: 'By' } } })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toBe('Regular expressions are not allowed. Filter on exact values; distinct lists them.')
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('an agent searches with $search, reads a hit in full, and gets back a refusal when its key cannot read text', async () => {
  const sent: Record<string, unknown>[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    sent.push(body)
    if (body.operation === 'aggregate') {
      return Response.json({ items: [{ _id: 'doc-7', name: 'Convertible Note', rank: 1 }], total: 1, hasMore: false })
    }
    if ((body.filter as { document_id?: string }).document_id === 'doc-8') {
      return Response.json({ detail: 'This key can view documents but not read their text.' }, { status: 403 })
    }
    return Response.json({
      items: [{ _id: 'doc-7#12', document_id: 'doc-7', project_id: 'room-1', page: 3, block: 12, type: 'text', content: 'Upon a Change of Control, the Notes convert.' }],
      total: 1,
      hasMore: false,
    })
  }) as typeof fetch
  try {
    const srv = server(
      buildTools({}, async () => stubContext(), () => ({ client: new MageClient('https://api.example.com', 'mk_test'), roomId: 'room-1' })),
    )
    const call = async (name: string, args: Record<string, unknown>) =>
      (await roundTrip(srv, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }))!.result as {
        content: { text: string }[]
        isError?: boolean
      }

    const pipeline = [{ $search: { phrase: { query: 'change of control', path: 'text' } } }, { $project: { name: 1, rank: 1 } }]
    const hits = await call('query', { operation: 'aggregate', collection: 'documents', pipeline })
    expect(JSON.parse(hits.content[0]!.text).items).toEqual([{ _id: 'doc-7', name: 'Convertible Note', rank: 1 }])
    expect(sent[0]).toEqual({ operation: 'aggregate', deals: ['room-1'], collection: 'documents', pipeline, skip: 0 })

    const read = await call('query', { operation: 'read', filter: { document_id: 'doc-7', block: { $gte: 10, $lte: 14 } } })
    expect(JSON.parse(read.content[0]!.text).items[0].content).toBe('Upon a Change of Control, the Notes convert.')
    expect(sent[1]).toEqual({ operation: 'read', deals: ['room-1'], filter: { document_id: 'doc-7', block: { $gte: 10, $lte: 14 } }, skip: 0 })

    const refused = await call('query', { operation: 'read', filter: { document_id: 'doc-8' } })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]!.text).toBe('This key can view documents but not read their text.')

    const renamed = await call('query', { operation: 'passages', filter: { document_id: 'doc-7' } })
    expect(renamed.isError).toBe(true)
    expect(renamed.content[0]!.text).toBe('`operation` must be one of find, count, distinct, aggregate, read. For the fields, call query_schema.')
    expect(sent).toHaveLength(3)
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('create_folder normalizes the path and requires one', async () => {
  const tools = buildTools({}, async () => stubContext())
  const created = (await toolByName(tools, 'create_folder').handler({
    folderPath: ' 01-Corporate / Charters ',
  })) as { path: string }
  expect(created.path).toBe('01-Corporate/Charters')

  await expect(toolByName(tools, 'create_folder').handler({})).rejects.toThrow('`folderPath` is required')
})

test('upload_documents validates paths before resolving the room', async () => {
  let resolved = false
  const tools = buildTools({}, async () => {
    resolved = true
    return stubContext()
  })
  await expect(toolByName(tools, 'upload_documents').handler({ paths: [] })).rejects.toThrow(
    'non-empty array',
  )
  expect(resolved).toBe(false)
})

const API = 'https://api.example.com'
const STORAGE = 'https://storage.example'

interface RoutedCall {
  url: string
  method?: string
  body?: unknown
}

interface UploadToolResult {
  uploaded: number
  failed: number
  results: { documentId?: string; folder: string | null; ok: boolean; error?: string }[]
}

async function uploadThroughRoutes(
  storage: () => Response,
  tool = 'upload_documents',
  extraArgs: Record<string, unknown> = {},
): Promise<{
  calls: RoutedCall[]
  result: UploadToolResult
}> {
  const root = mkdtempSync(join(tmpdir(), 'mage-mcp-upload-'))
  const calls: RoutedCall[] = []
  const previousFetch = globalThis.fetch
  resetRelayPin()
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const call: RoutedCall = { url: String(url), method: init?.method, body: init?.body }
    calls.push(call)
    if (call.url.includes('/uploads/multipart/initiate')) {
      return Response.json({
        upload_id: 'u1',
        chunk_size: 4,
        total_parts: 3,
        presigned_urls: { '1': `${STORAGE}/part/1`, '2': `${STORAGE}/part/2`, '3': `${STORAGE}/part/3` },
        transfer_mode: 'multipart',
      })
    }
    if (call.url.startsWith(STORAGE)) return storage()
    if (call.url.includes('/uploads/multipart/u1/part/')) {
      const n = new URL(call.url).pathname.split('/').pop()
      return new Response(null, { status: 200, headers: { etag: `"relay-${n}"` } })
    }
    if (call.url.includes('/uploads/multipart/u1/complete')) {
      return Response.json({ document_id: 'd1', status: 'processing' })
    }
    if (call.url.includes('/document-requests?')) {
      const item = { id: 'req-1', title: 'Board Minutes', description: 'Minutes', number: { group: 1, row: 3 }, status: 'requested' }
      return Response.json({ requests: [item], total: 1 })
    }
    if (call.url.endsWith('/document-requests/req-1/fulfill')) {
      const { addDocumentIds } = JSON.parse(String(call.body)) as { addDocumentIds: string[] }
      return Response.json({ id: 'req-1', description: 'Minutes', status: 'received', fulfilledByDocumentIds: addDocumentIds })
    }
    if (call.url.includes('/projects/room-1/documents?')) {
      return Response.json({ documents: [{ id: 'doc-7', name: 'Minutes 2025.pdf', status: 'ready', folder_path: 'Legal', created_at: '2026-01-01T00:00:00Z' }] })
    }
    throw new Error(`unrouted fetch: ${call.url}`)
  }) as typeof fetch
  try {
    mkdirSync(join(root, 'Legal'))
    writeFileSync(join(root, 'Legal', 'x.pdf'), '0123456789')
    const context = {
      client: new MageClient(API, 'k'),
      roomId: 'room-1',
      baseUrl: API,
    } as unknown as RunContext
    const tools = buildTools({}, async () => context)
    const result = (await toolByName(tools, tool).handler({
      paths: [join(root, 'Legal')],
      ...extraArgs,
    })) as UploadToolResult
    return { calls, result }
  } finally {
    globalThis.fetch = previousFetch
    rmSync(root, { recursive: true, force: true })
  }
}

test('upload_documents sends each part straight to storage, never the whole file to the API', async () => {
  let n = 0
  const { calls, result } = await uploadThroughRoutes(() => {
    n += 1
    return new Response(null, { status: 200, headers: { etag: `"direct-${n}"` } })
  })

  expect(result.uploaded).toBe(1)
  expect(result.failed).toBe(0)
  expect(result.results[0]!.documentId).toBe('d1')
  expect(calls.filter((c) => c.url.startsWith(STORAGE)).map((c) => c.url)).toEqual([
    `${STORAGE}/part/1`,
    `${STORAGE}/part/2`,
    `${STORAGE}/part/3`,
  ])
  expect(calls.some((c) => c.method === 'POST' && c.url.includes('/documents'))).toBe(false)
  const complete = calls.find((c) => c.url.includes('/complete'))!
  expect(JSON.parse(complete.body as string).parts).toEqual([
    { partNumber: 1, etag: 'direct-1' },
    { partNumber: 2, etag: 'direct-2' },
    { partNumber: 3, etag: 'direct-3' },
  ])
})

test('upload_documents relays a part through the API when storage never answers', async () => {
  const { calls, result } = await uploadThroughRoutes(() => {
    throw new TypeError('fetch failed')
  })

  expect(result.uploaded).toBe(1)
  expect(isRelayPinned()).toBe(true)
  resetRelayPin()
  expect(
    calls
      .filter((c) => c.url.includes('/uploads/multipart/u1/part/'))
      .map((c) => [c.url, Buffer.from(c.body as Uint8Array).toString()]),
  ).toEqual([
    [`${API}/api/v1/uploads/multipart/u1/part/1?project_id=room-1`, '0123'],
    [`${API}/api/v1/uploads/multipart/u1/part/2?project_id=room-1`, '4567'],
    [`${API}/api/v1/uploads/multipart/u1/part/3?project_id=room-1`, '89'],
  ])
  expect(calls.some((c) => c.method === 'POST' && c.url.includes('/documents'))).toBe(false)
})

const storageOk = () => {
  let n = 0
  return () => {
    n += 1
    return new Response(null, { status: 200, headers: { etag: `"direct-${n}"` } })
  }
}

test('upload_documents reports the file it uploaded and the document it became', async () => {
  const { result } = await uploadThroughRoutes(storageOk())

  expect(result.uploaded).toBe(1)
  expect(result.failed).toBe(0)
  expect(result.results[0]!.documentId).toBe('d1')
})

test('respond_to_request uploads the files and attaches them with the documents named, in one attach', async () => {
  const { calls, result } = await uploadThroughRoutes(storageOk(), 'respond_to_request', {
    request: '1.3',
    documents: ['Legal/Minutes 2025.pdf'],
  })

  const attach = calls.find((c) => c.url.endsWith('/fulfill'))!
  expect(attach.url).toBe(`${API}/api/v1/projects/room-1/document-requests/req-1/fulfill`)
  expect(JSON.parse(attach.body as string)).toEqual({ addDocumentIds: ['d1', 'doc-7'], partial: false })
  expect((result as UploadToolResult & { request: RequestItem }).request.status).toBe('Received')
})

test('upload_documents never counts a failed file as uploaded', async () => {
  const { result } = await uploadThroughRoutes(() => new Response(null, { status: 400 }))

  expect(result.uploaded).toBe(0)
  expect(result.failed).toBe(1)
  expect(result.results[0]!.ok).toBe(false)
})

const DOWNLOAD_BODY = 'the bytes'

async function downloadInto(name: string, destDir: string, fileName?: string): Promise<string> {
  const tools = buildTools({}, async () =>
    stubContext({
      listDocuments: async () => [{ ...DOCS[0]!, id: 'doc-9', name, fileName, folderPath: null }],
      getDocumentUrl: async () => ({ url: 'https://files.example.com/doc-9', filename: 'x' }),
    }),
  )
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(DOWNLOAD_BODY)) as unknown as typeof fetch
  try {
    const result = (await toolByName(tools, 'download_document').handler({
      document: 'doc-9',
      destDir,
    })) as { savedTo: string }
    return result.savedTo
  } finally {
    globalThis.fetch = previousFetch
  }
}

test('download_document saves a plain name into the chosen folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mage-mcp-download-'))
  try {
    const dest = join(root, 'a', 'b')
    const savedTo = await downloadInto('Charter.pdf', dest)
    expect(resolvePath(savedTo)).toBe(join(resolvePath(dest), 'Charter.pdf'))
    expect(readFileSync(savedTo, 'utf8')).toBe(DOWNLOAD_BODY)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('download_document saves a renamed document under the file name the server serves', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mage-mcp-download-'))
  try {
    const savedTo = await downloadInto('Board consent 3/15/2024', root, 'Board consent 3-15-2024.pdf')
    expect(resolvePath(savedTo)).toBe(join(resolvePath(root), 'Board consent 3-15-2024.pdf'))
    expect(readFileSync(savedTo, 'utf8')).toBe(DOWNLOAD_BODY)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('download_document keeps a traversing name inside the chosen folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mage-mcp-download-'))
  try {
    const dest = join(root, 'a', 'b')
    const savedTo = await downloadInto('../../escaped.txt', dest)
    expect(resolvePath(savedTo).startsWith(resolvePath(dest) + sep)).toBe(true)
    expect(existsSync(join(dest, 'escaped.txt'))).toBe(true)
    expect(existsSync(join(root, 'escaped.txt'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('download_document keeps an absolute name inside the chosen folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mage-mcp-download-'))
  try {
    const dest = join(root, 'dest')
    const savedTo = await downloadInto(join(root, 'absolute.txt'), dest)
    expect(resolvePath(savedTo)).toBe(join(resolvePath(dest), 'absolute.txt'))
    expect(existsSync(join(root, 'absolute.txt'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the room context is resolved once and cached across tool calls', async () => {
  let resolutions = 0
  const tools = buildTools({}, async () => {
    resolutions += 1
    return stubContext()
  })
  await toolByName(tools, 'list_documents').handler({})
  await toolByName(tools, 'list_documents').handler({ folder: '01-Corporate' })
  expect(resolutions).toBe(1)
})

async function inAgentHome(
  run: (home: string, calls: { url: string; body?: unknown }[], tools: McpTool[]) => Promise<void>,
): Promise<void> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mage-mcp-agent-')))
  const previousXdg = process.env.XDG_CONFIG_HOME
  const previousFetch = globalThis.fetch
  process.env.XDG_CONFIG_HOME = join(home, 'settings')
  mkdirSync(join(home, 'settings', 'mage'), { recursive: true })
  writeFileSync(join(home, 'settings', 'mage', 'config.json'), '{"apiKey":"k"}')
  const calls: { url: string; body?: unknown }[] = []
  let n = 0
  resetRelayPin()
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const call = { url: String(url), body: init?.body }
    calls.push(call)
    if (call.url.includes('/uploads/multipart/initiate')) {
      n += 1
      return Response.json({
        upload_id: `u${n}`,
        chunk_size: 1024,
        total_parts: 1,
        presigned_urls: { '1': `${STORAGE}/u${n}/part/1` },
        transfer_mode: 'multipart',
      })
    }
    if (call.url.startsWith(STORAGE)) return new Response(null, { status: 200, headers: { etag: '"e"' } })
    if (call.url.includes('/complete')) {
      return Response.json({ document_id: `d-${new URL(call.url).pathname.split('/').at(-2)}`, status: 'processing' })
    }
    if (call.url.startsWith('https://files.example.com/')) return new Response(DOWNLOAD_BODY)
    throw new Error(`unrouted fetch: ${call.url}`)
  }) as typeof fetch
  const context = {
    client: new MageClient(API, 'k'),
    roomId: 'room-1',
    baseUrl: API,
  } as unknown as RunContext
  const roomCalls = {
    ...context,
    client: Object.assign(context.client, {
      listDocuments: async () => [{ ...DOCS[0]!, id: 'doc-9', name: 'Charter.pdf', folderPath: null }],
      getDocumentUrl: async () => ({ url: 'https://files.example.com/doc-9', filename: 'x' }),
    }),
  } as unknown as RunContext
  try {
    await run(home, calls, buildTools({}, async () => roomCalls))
  } finally {
    globalThis.fetch = previousFetch
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdg
    rmSync(home, { recursive: true, force: true })
  }
}

test('an agent cannot upload a hidden folder or the CLI settings, and nothing is sent', async () => {
  await inAgentHome(async (home, calls, tools) => {
    mkdirSync(join(home, '.ssh'))
    writeFileSync(join(home, '.ssh', 'id_ed25519'), 'secret')
    mkdirSync(join(home, 'Deal'))
    writeFileSync(join(home, 'Deal', 'Charter.pdf'), 'charter')
    const upload = toolByName(tools, 'upload_documents')

    await expect(upload.handler({ paths: [join(home, '.ssh')] })).rejects.toThrow(
      "An agent can't upload hidden files or folders",
    )
    await expect(upload.handler({ paths: [join(home, '.ssh', 'id_ed25519')] })).rejects.toThrow(
      "An agent can't upload hidden files or folders",
    )
    await expect(upload.handler({ paths: [join(home, 'Deal', '..', '.ssh')] })).rejects.toThrow(
      "An agent can't upload hidden files or folders",
    )
    await expect(upload.handler({ paths: [join(home, 'Deal'), join(home, '.ssh')] })).rejects.toThrow(
      "An agent can't upload hidden files or folders",
    )
    await expect(upload.handler({ paths: [join(home, 'settings', 'mage')] })).rejects.toThrow(
      "An agent can't upload the CLI's settings folder",
    )
    await expect(
      toolByName(tools, 'respond_to_request').handler({ request: '1.1', paths: [join(home, '.ssh')] }),
    ).rejects.toThrow("An agent can't upload hidden files or folders")
    expect(calls).toEqual([])
  })
})

test('an agent uploading a folder sends what you see in it, never its hidden folders', async () => {
  await inAgentHome(async (home, calls, tools) => {
    mkdirSync(join(home, 'Deal', 'Corp', '.private'), { recursive: true })
    writeFileSync(join(home, 'Deal', 'Charter.pdf'), 'charter')
    writeFileSync(join(home, 'Deal', 'Corp', 'Bylaws.pdf'), 'bylaws')
    writeFileSync(join(home, 'Deal', '.env'), 'KEY=secret')
    writeFileSync(join(home, 'Deal', 'Corp', '.private', 'notes.txt'), 'notes')

    const result = (await toolByName(tools, 'upload_documents').handler({
      paths: [join(home, 'Deal')],
    })) as UploadToolResult

    expect(result.uploaded).toBe(2)
    expect(result.results.map((r) => r.folder).sort()).toEqual(['Corp', null].sort())
    const sent = calls
      .filter((c) => c.url.includes('/uploads/multipart/initiate'))
      .map((c) => (JSON.parse(c.body as string) as { filename: string }).filename)
    expect(sent.sort()).toEqual(['Bylaws.pdf', 'Charter.pdf'])
  })
})

test('an agent cannot download into a hidden folder or the CLI settings', async () => {
  await inAgentHome(async (home, calls, tools) => {
    const download = toolByName(tools, 'download_document')

    await expect(download.handler({ document: 'doc-9', destDir: join(home, '.ssh') })).rejects.toThrow(
      "An agent can't download into a hidden folder",
    )
    await expect(
      download.handler({ document: 'doc-9', destDir: join(home, 'settings', 'mage') }),
    ).rejects.toThrow("An agent can't download into the CLI's settings folder")
    expect(existsSync(join(home, '.ssh'))).toBe(false)
    expect(calls).toEqual([])

    const saved = (await download.handler({ document: 'doc-9', destDir: join(home, 'Downloads', 'Deal') })) as {
      savedTo: string
    }
    expect(readFileSync(saved.savedTo, 'utf8')).toBe(DOWNLOAD_BODY)
  })
})

test('an agent cannot delete: no tool removes a document or a folder', () => {
  const names = buildTools({}, async () => stubContext()).map((t) => t.name)
  expect(names.filter((name) => /(^|_)(delete|remove|rm|trash|purge)(_|$)/.test(name))).toEqual([])
})

test('the server shakes hands and lists its tools when no key resolves, and a call says why', async () => {
  const srv = server(
    buildTools({}, async () => {
      throw new Error('Not logged in. Run `mage login`, or set MAGE_API_KEY for headless use.')
    }),
  )

  const init = await roundTrip(srv, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  const list = await roundTrip(srv, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const call = await roundTrip(srv, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_documents', arguments: {} },
  })

  expect(init!.error).toBeUndefined()
  expect((list!.result as { tools: unknown[] }).tools.length).toBeGreaterThan(0)
  expect(call!.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('MAGE_API_KEY') }] })
})

test('serve answers in arrival order, one JSON-RPC frame per line, even when an earlier call is slow', async () => {
  let releaseSlow: (() => void) | undefined
  const slow: McpTool = {
    name: 'slow',
    description: 'Waits until released',
    inputSchema: { type: 'object', properties: {} },
    handler: () => new Promise((resolve) => (releaseSlow = () => resolve('slow done'))),
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const written: string[] = []
  output.on('data', (chunk) => written.push(String(chunk)))
  const served = server([slow, ECHO_TOOL]).serve(input, output)
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve))

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow' } })}\n`)
  input.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { value: 'fast' } } })}\n`,
  )
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  while (!releaseSlow) await nextTurn()
  await nextTurn()
  releaseSlow()
  input.end()
  await served

  const frames = written
    .join('')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { jsonrpc: string; id: number })
  expect(frames.map((frame) => frame.id)).toEqual([1, 2])
  expect(frames.every((frame) => frame.jsonrpc === '2.0')).toBe(true)
})
