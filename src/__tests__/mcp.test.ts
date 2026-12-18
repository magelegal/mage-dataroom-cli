import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { join, resolve as resolvePath, sep } from 'node:path'
import { type DocumentSummary, FORCE_HINT, MageClient } from '../client'
import type { RunContext } from '../context'
import { McpServer, type McpTool } from '../mcp'
import { buildTools } from '../commands/dataroom/mcp'
import { OWNERS, UNDO_WITH } from '../tools/notes'
import { NO_ROOM_GIVEN } from '../tools/schemas'
import { INCLUDE_DOCUMENTS_HINT, NO_ANSWER, NO_CHANGE, ONE_ANSWER } from '../tools/shared'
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

const ONLY_READS = [
  'browse_source',
  'get_download_url',
  'get_import',
  'list_documents',
  'list_imports',
  'list_people',
  'list_requests',
  'list_rooms',
  'query',
  'search_source',
]

const PRODUCTS_AND_PROGRAMS = [
  'Anthropic', 'ChatGPT', 'CLI', 'Claude', 'Codex', 'Copilot', 'Cursor', 'Gemini', 'MCP', 'OpenAI', 'curl', 'mage',
  'npm', 'npx', 'wget',
]
const TOOLS_ONLY_ON_THE_HOSTED_SERVER = [
  'cancel_upload', 'finish_upload', 'import_attachments', 'sign_upload', 'start_upload',
]

function saidIn(schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(saidIn)
  if (typeof schema !== 'object' || schema === null) return []
  const { title, description } = schema as Record<string, unknown>
  const own = [title, description].filter((text): text is string => typeof text === 'string')
  return [...own, ...Object.entries(schema).flatMap(([key, value]) => (key === 'examples' ? [] : saidIn(value)))]
}

test('every tool has a title, and its text says what it does without naming another tool, a product or a program', async () => {
  const srv = server(buildTools({}, async () => stubContext()))
  const hello = await roundTrip(srv, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  const listed = await roundTrip(srv, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const tools = (listed!.result as { tools: McpTool[] }).tools
  const names = [...tools.map((tool) => tool.name), ...TOOLS_ONLY_ON_THE_HOSTED_SERVER, ...PRODUCTS_AND_PROGRAMS]
  const namedIn = (texts: string[], own: string[] = []) => {
    const words = new Set(texts.join(' ').match(/\w+/g))
    return names.filter((name) => words.has(name) && !own.includes(name))
  }

  expect(tools.filter((tool) => !tool.title).map((tool) => tool.name)).toEqual([])
  expect(
    tools
      .map((tool) => ({
        tool: tool.name,
        names: namedIn(saidIn(tool), [tool.name, ...Object.keys(tool.inputSchema.properties as object)]),
      }))
      .filter((found) => found.names.length > 0),
  ).toEqual([])
  expect(namedIn([(hello!.result as { instructions?: string }).instructions ?? ''])).toEqual([])
})

test('tools/list tells the client which data room tools only read', async () => {
  const res = await roundTrip(server(buildTools({}, async () => stubContext())), {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
  })
  const tools = (res!.result as { tools: { name: string; annotations?: Record<string, boolean> }[] }).tools
  const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]))
  expect(hints.update_request).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: false })
  expect(hints.search_source).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true })
  expect(hints.upload_documents).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true })
  expect(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).toSorted()).toEqual(ONLY_READS)
  expect(tools.filter((t) => t.annotations?.destructiveHint === t.annotations?.readOnlyHint)).toEqual([])
})

async function withRoutes<T>(
  route: (call: RoutedCall) => Response,
  run: (tools: McpTool[], calls: RoutedCall[]) => Promise<T>,
): Promise<T> {
  const calls: RoutedCall[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const call: RoutedCall = { url: String(url), method: init?.method ?? 'GET', body: init?.body }
    calls.push(call)
    return route(call)
  }) as typeof fetch
  try {
    return await run(buildTools({}, () => ({ client: new MageClient(API, 'k'), roomId: 'room-1' })), calls)
  } finally {
    globalThis.fetch = previousFetch
  }
}

const WIRE_REQUEST = {
  id: 'req-1',
  number: { group: 1, row: 1 },
  title: 'Certificate of Incorporation',
  description: 'Certificate of Incorporation',
  category: 'corporate-docs',
  status: 'requested',
  responseText: null,
  fulfilledByDocumentIds: [],
  practiceGroup: 'corporate',
}

test('an agent reads a page of the Request List, files a request, and answers by document id or in words, one per call', async () => {
  await withRoutes(
    (call) => {
      if (call.url.includes('/document-requests?')) return Response.json({ requests: [WIRE_REQUEST], total: 1 })
      if (call.url.endsWith('/projects/room-2/document-requests')) {
        return Response.json({ ...WIRE_REQUEST, id: 'req-3', ...JSON.parse(String(call.body)) })
      }
      if (call.url.endsWith('/document-requests/req-1/fulfill')) {
        return Response.json({ ...WIRE_REQUEST, status: 'received', fulfilledByDocumentIds: ['doc-1'] })
      }
      if (call.url.endsWith('/document-requests/req-1/status')) {
        return Response.json({ ...WIRE_REQUEST, status: 'received', responseText: JSON.parse(String(call.body)).responseText })
      }
      throw new Error(`unrouted fetch: ${call.url}`)
    },
    async (tools, calls) => {
      const listed = (await toolByName(tools, 'list_requests').handler({ limit: 50 })) as { requests: Record<string, unknown>[] }
      expect(calls[0]!.url).toBe(`${API}/api/v1/projects/room-1/document-requests?sort_by=created_at&sort_order=asc&skip=0&limit=50`)
      expect(listed.requests[0]).not.toHaveProperty('practiceGroup')

      const added = (await toolByName(tools, 'create_request').handler({ room: 'room-2', title: 'Board Minutes', category: 'corporate-docs' })) as Record<string, unknown>
      expect(JSON.parse(String(calls[1]!.body))).toMatchObject({ title: 'Board Minutes', description: 'Board Minutes', category: 'corporate-docs' })
      expect(added.id).toBe('req-3')

      const linked = (await toolByName(tools, 'respond_to_request').handler({ request: 'req-1', documents: ['doc-1'] })) as Record<string, unknown>
      expect(JSON.parse(String(calls[2]!.body))).toEqual({ addDocumentIds: ['doc-1'], partial: false })
      expect(linked.status).toBe('received')

      await toolByName(tools, 'respond_to_request').handler({ request: 'req-1', text: 'No amendments since formation.', received: true })
      expect(JSON.parse(String(calls[3]!.body))).toEqual({ responseText: 'No amendments since formation.', status: 'received' })

      await expect(
        toolByName(tools, 'respond_to_request').handler({ request: 'req-1', documents: ['doc-1'], text: 'Attached.' }),
      ).rejects.toThrow(ONE_ANSWER)
      await expect(toolByName(tools, 'respond_to_request').handler({ request: 'req-1' })).rejects.toThrow(NO_ANSWER)
      expect(calls).toHaveLength(4)
    },
  )
})

test('an agent files a request with a priority, reads it back, and sends none when the person gave none', async () => {
  const filed: Record<string, unknown>[] = []
  await withRoutes(
    (call) => {
      if (call.method === 'GET') return Response.json({ requests: filed, total: filed.length })
      const sent = JSON.parse(String(call.body)) as Record<string, unknown>
      const row = { ...WIRE_REQUEST, id: `req-${filed.length + 1}`, priority: 'medium', ...sent }
      filed.push(row)
      return Response.json(row)
    },
    async (tools, calls) => {
      const create = toolByName(tools, 'create_request')
      const urgent = (await create.handler({ title: 'Board Minutes', priority: 'high' })) as Record<string, unknown>
      const plain = (await create.handler({ title: 'Stock Ledger' })) as Record<string, unknown>
      const listed = (await toolByName(tools, 'list_requests').handler({})) as { requests: Record<string, unknown>[] }

      expect(JSON.parse(String(calls[0]!.body))).toHaveProperty('priority', 'high')
      expect(JSON.parse(String(calls[1]!.body))).not.toHaveProperty('priority')
      expect([urgent.priority, plain.priority]).toEqual(['high', 'medium'])
      expect(listed.requests.map((r) => [r.title, r.priority])).toEqual([
        ['Board Minutes', 'high'],
        ['Stock Ledger', 'medium'],
      ])
    },
  )
})

test('an agent finds a person, edits only what it names on a request, and clears what it sends null', async () => {
  await withRoutes(
    (call) => {
      if (call.url.endsWith('/invitations/projects/room-1/collaborators')) {
        return Response.json([
          { id: 'user-jordan', fullName: 'Jordan Lee', email: 'jordan@example.com', dealTeam: true, projectRole: 'project-member' },
        ])
      }
      const sent = JSON.parse(String(call.body)) as Record<string, unknown>
      return Response.json({ ...WIRE_REQUEST, ...sent, assignedToName: 'Jordan Lee' })
    },
    async (tools, calls) => {
      const listed = await toolByName(tools, 'list_people').handler({})
      const update = toolByName(tools, 'update_request')
      const edited = (await update.handler({
        request: 'req-1',
        priority: 'critical',
        dueDate: '2026-12-18',
        assignedToUserId: 'user-jordan',
      })) as Record<string, unknown>
      await update.handler({
        room: 'room-2',
        request: 'req-1',
        dueDate: null,
        receivedDay: null,
        responseText: null,
        assignedToUserId: null,
      })

      expect(listed).toEqual({
        people: [{ id: 'user-jordan', fullName: 'Jordan Lee', email: 'jordan@example.com', dealTeam: true }],
        note: OWNERS,
      })
      expect([calls[1]!.method, calls[1]!.url]).toEqual([
        'PUT',
        `${API}/api/v1/projects/room-1/document-requests/req-1`,
      ])
      expect(JSON.parse(String(calls[1]!.body))).toEqual({
        priority: 'critical',
        dueDate: '2026-12-18',
        assignedToUserId: 'user-jordan',
      })
      expect([edited.priority, edited.dueDate, edited.assignedToName]).toEqual(['critical', '2026-12-18', 'Jordan Lee'])
      expect(calls[2]!.url).toBe(`${API}/api/v1/projects/room-2/document-requests/req-1`)
      expect(JSON.parse(String(calls[2]!.body))).toEqual({
        dueDate: null,
        receivedDay: null,
        responseText: '',
        assignedToUserId: '',
      })
      await expect(update.handler({ request: 'req-1' })).rejects.toThrow(NO_CHANGE)
      await expect(update.handler({ request: 'req-1', priority: 'low', requestedDay: null })).rejects.toThrow(
        '`requestedDay` can be changed but not cleared.',
      )
      expect(calls).toHaveLength(3)
    },
  )
})

test('an agent deletes one request per call, and hears the reason when it may not', async () => {
  const refusal = "This API key can't delete documents, folders or requests. In Settings, API keys, make a key that can."
  await withRoutes(
    (call) =>
      call.url.endsWith('/req-1') ? new Response(null, { status: 204 }) : Response.json({ detail: refusal }, { status: 403 }),
    async (tools, calls) => {
      const remove = toolByName(tools, 'delete_request')

      expect(await remove.handler({ request: 'req-1' })).toEqual({ deleted: 'req-1' })
      await expect(remove.handler({ room: 'room-2', request: 'req-2' })).rejects.toThrow(refusal)
      await expect(remove.handler({})).rejects.toThrow('Pass `request`.')
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        `DELETE ${API}/api/v1/projects/room-1/document-requests/req-1`,
        `DELETE ${API}/api/v1/projects/room-2/document-requests/req-2`,
      ])
      expect(remove.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: false })
    },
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

test('list_documents asks the room for one page of one folder and returns each document with its id', async () => {
  await withRoutes(
    () =>
      Response.json({
        documents: [{ id: 'doc-1', name: 'Charter.pdf', folder_path: '01-Corporate', status: 'ready', vault_index_number: '1.1', s3_key: 'x' }],
        total: 1,
        has_more: false,
      }),
    async (tools, calls) => {
      const page = (await toolByName(tools, 'list_documents').handler({ room: 'room-9', folder: '01-Corporate', skip: 100 })) as {
        documents: Record<string, unknown>[]
        has_more: boolean
      }
      expect(calls[0]!.url).toBe(`${API}/api/v1/projects/room-9/documents?exclude_shortcuts=true&skip=100&limit=100&folder_path=01-Corporate`)
      expect(page.documents).toEqual([{ id: 'doc-1', name: 'Charter.pdf', folder_path: '01-Corporate', status: 'ready', vault_index_number: '1.1' }])
      expect(page.has_more).toBe(false)
    },
  )
})

test('a room tool with no room given and none chosen asks for one, and sends nothing', async () => {
  const sent: string[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (url: unknown) => {
    sent.push(String(url))
    return Response.json({})
  }) as typeof fetch
  try {
    const tools = buildTools({}, () => ({ client: new MageClient(API, 'k') }))
    await expect(toolByName(tools, 'list_imports').handler({})).rejects.toThrow(NO_ROOM_GIVEN)
    expect(sent).toEqual([])
  } finally {
    globalThis.fetch = previousFetch
  }
})

test('an agent asks in SQL alone, the room named in its own WHERE, and gets a refusal back as the server words it', async () => {
  const sent: Record<string, unknown>[] = []
  const previousFetch = globalThis.fetch
  const takesSql = 'query: search() takes the words as one quoted text.'
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe('https://api.example.com/api/v1/query')
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    sent.push(body)
    if (String(body.sql).includes('search(name)')) return Response.json({ detail: takesSql }, { status: 422 })
    return Response.json({ columns: ['name', 'n'], rows: [['Bylaws', 3]], truncated: false })
  }) as typeof fetch
  try {
    const srv = server(buildTools({}, () => ({ client: new MageClient('https://api.example.com', 'mk_test'), roomId: 'room-1' })))
    const call = async (name: string, args: Record<string, unknown>) =>
      (await roundTrip(srv, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }))!.result as {
        content: { text: string }[]
        isError?: boolean
      }
    const asked = "SELECT name, count(*) AS n FROM documents WHERE room_id = 'room-2' GROUP BY name"

    const answered = await call('query', { sql: asked })
    const refused = await call('query', { sql: 'SELECT * FROM search(name)' })
    const empty = await call('query', {})

    expect(JSON.parse(answered.content[0]!.text)).toEqual({ columns: ['name', 'n'], rows: [['Bylaws', 3]], truncated: false })
    expect(sent).toEqual([{ sql: asked }, { sql: 'SELECT * FROM search(name)' }])
    expect([refused.isError, refused.content[0]!.text]).toEqual([true, takesSql])
    expect([empty.isError, empty.content[0]!.text]).toEqual([true, 'Pass `sql`.'])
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

  await expect(toolByName(tools, 'create_folder').handler({})).rejects.toThrow('Pass `folderPath`.')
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

test('upload_documents puts the files in the room the agent names', async () => {
  const { calls } = await uploadThroughRoutes(storageOk(), 'upload_documents', { room: 'room-2' })

  expect(calls.find((c) => c.url.includes('/initiate'))!.url).toBe(`${API}/api/v1/uploads/multipart/initiate?project_id=room-2`)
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
  await toolByName(tools, 'create_folder').handler({ folderPath: 'Corporate' })
  await toolByName(tools, 'create_folder').handler({ folderPath: 'Corporate/Charters' })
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

test('an agent never overwrites a file on this machine or writes through a link, and nothing is fetched', async () => {
  await inAgentHome(async (home, calls, tools) => {
    const download = toolByName(tools, 'download_document')
    const deal = join(home, 'Deal')
    const elsewhere = join(home, 'elsewhere.txt')
    mkdirSync(deal)
    writeFileSync(join(deal, 'Charter.pdf'), 'the attorney’s own copy')
    writeFileSync(elsewhere, 'a file the link points at')
    const linked = join(home, 'Linked')
    mkdirSync(linked)
    symlinkSync(elsewhere, join(linked, 'Charter.pdf'))

    await expect(download.handler({ document: 'doc-9', destDir: deal })).rejects.toThrow(
      `"${join(deal, 'Charter.pdf')}" is already there, so it was left as it is.`,
    )
    await expect(download.handler({ document: 'doc-9', destDir: linked })).rejects.toThrow('is already there')

    expect(readFileSync(join(deal, 'Charter.pdf'), 'utf8')).toBe('the attorney’s own copy')
    expect(readFileSync(elsewhere, 'utf8')).toBe('a file the link points at')
    expect(calls).toEqual([])
  })
})

test('with no folder named, an agent downloads into the current folder only when it is not hidden', async () => {
  await inAgentHome(async (home, _calls, tools) => {
    const download = toolByName(tools, 'download_document')
    const before = process.cwd()
    try {
      mkdirSync(join(home, '.ssh'))
      process.chdir(join(home, '.ssh'))
      await expect(download.handler({ document: 'doc-9' })).rejects.toThrow("An agent can't download into a hidden folder")
      expect(existsSync(join(home, '.ssh', 'Charter.pdf'))).toBe(false)

      mkdirSync(join(home, 'Deal'))
      process.chdir(join(home, 'Deal'))
      const saved = (await download.handler({ document: 'doc-9' })) as { savedTo: string }
      expect(readFileSync(join(home, 'Deal', saved.savedTo), 'utf8')).toBe(DOWNLOAD_BODY)
    } finally {
      process.chdir(before)
    }
  })
})

test('an agent deletes one thing per call, a folder with its documents only when told to, and can undo it', async () => {
  const run = { deletionId: 'del-1', requestedCount: 3, undoCapSeconds: 600, undoWindowSeconds: 20 }
  await withRoutes(
    (call) => {
      const path = call.url.replace(`${API}/api/v1`, '')
      if (path === '/documents/doc-1') return Response.json({ deletion: null, keptDocumentIds: ['doc-1'] })
      if (path === '/projects/room-1/folders?path=Legal') {
        return Response.json({ detail: `Folder 'Legal' contains 3 document(s). ${FORCE_HINT}` }, { status: 400 })
      }
      if (path === '/projects/room-1/folders?path=Legal&force=true') {
        return Response.json({ success: true, path: 'Legal', message: 'Deleting', deletion: run })
      }
      if (path === '/projects/room-1/deletions/del-1/undo') {
        return Response.json({
          deletionId: 'del-1',
          status: 'undone',
          documentCount: 0,
          folderCount: 1,
          totalDocumentCount: 3,
        })
      }
      throw new Error(`unrouted fetch: ${call.method} ${call.url}`)
    },
    async (tools, calls) => {
      const folder = toolByName(tools, 'delete_folder')
      const kept = await toolByName(tools, 'delete_document').handler({ document_id: 'doc-1' })
      await expect(folder.handler({ folderPath: 'Legal', includeDocuments: false })).rejects.toThrow(
        `Folder 'Legal' contains 3 document(s). ${INCLUDE_DOCUMENTS_HINT}`,
      )
      const deleted = await folder.handler({ folderPath: '/Legal/', includeDocuments: true })
      const undone = await toolByName(tools, 'undo_delete').handler({ deletion_id: 'del-1' })

      expect(kept).toEqual({ keptDocumentIds: ['doc-1'] })
      expect(deleted).toEqual({
        path: 'Legal',
        message: 'Deleting',
        deletionId: 'del-1',
        documentCount: 3,
        undoForSeconds: 600,
        note: UNDO_WITH,
      })
      expect(undone).toEqual({ deletionId: 'del-1', status: 'undone', documentCount: 3, folderCount: 1 })
      expect(calls.map((c) => c.method)).toEqual(['DELETE', 'DELETE', 'DELETE', 'POST'])
      for (const name of ['delete_document', 'delete_folder']) {
        expect(toolByName(tools, name).annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
      }
    },
  )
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
