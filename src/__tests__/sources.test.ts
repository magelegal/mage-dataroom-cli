import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MageClient } from '../client'
import { buildTools } from '../commands/dataroom/mcp'
import { importFilesCommand, importFoldersCommand, importsCommand } from '../commands/dataroom/imports'
import { McpServer } from '../mcp'
import { setJsonMode } from '../output'
import shared from '../tool-schemas.json'
import { AFTER_CONNECTING, CONNECT_LINK, FOLLOW_IMPORT, SEVERAL_RESULTS } from '../tools/notes'
import { withOptionalRoom } from '../tools/schemas'

const API = 'https://api.example.com'
const LOCAL_ONLY_BYTE_MOVERS = ['upload_documents', 'download_document']

const NOT_CONNECTED = 'SharePoint is not connected to your Mage account. Connect it, then try again.'
const DILIGENCE = { id: 'fld-7', name: 'Diligence', path: '/ExampleCo/Diligence', parentId: 'fld-1', itemCount: 214, selectable: true }
const STATUS = {
  workflowId: 'imp-1',
  status: 'completed',
  totalFiles: 214,
  processedFiles: 214,
  syncedFiles: 212,
  skippedFiles: 0,
  failedFiles: 2,
  failures: [
    { fileName: 'Lease.pdf', reason: 'The file is password protected.' },
    { fileName: 'Model.xlsm', reason: 'SharePoint would not release this file.' },
  ],
}

interface Call {
  method: string
  url: string
  body?: unknown
}

let calls: Call[]
let connected: boolean
let tmp: string
const realFetch = globalThis.fetch
const envBackup = { ...process.env }
const realWrite = process.stdout.write.bind(process.stdout)

beforeEach(() => {
  calls = []
  connected = true
  tmp = mkdtempSync(join(tmpdir(), 'mage-cli-sources-'))
  process.env.XDG_CONFIG_HOME = tmp
  process.env.MAGE_API_KEY = 'mk_test'
  process.env.MAGE_ROOM_ID = 'room-1'
  process.env.MAGE_API_URL = API
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const call = { method: init?.method ?? 'GET', url: String(url), body: init?.body }
    calls.push(call)
    const path = new URL(call.url).pathname
    if (path === '/api/v1/data-room/search-by-slug/sharepoint') {
      if (!connected) return Response.json({ detail: { message: NOT_CONNECTED, errorType: 'provider_auth' } }, { status: 400 })
      const hits = [{ kind: 'folder', folder: DILIGENCE, ancestors: [] }]
      const again = new URL(call.url).searchParams.get('q') === 'Dil' ? hits : []
      return Response.json({ hits: [...hits, ...again], nextCursor: null })
    }
    if (path === '/api/v1/data-room/me/connections/authorize') {
      return Response.json({ url: 'https://connect.example.com/sharepoint' })
    }
    if (path === '/api/v1/data-room/import-by-slug/sharepoint/folder') {
      const { folderId } = JSON.parse(String(call.body)) as { folderId: string }
      if (folderId === 'fld-locked') return Response.json({ detail: 'This folder is a site. Open it and import a library.' }, { status: 400 })
      return Response.json({ workflowId: 'imp-1', fileCount: 214, message: 'Import started' })
    }
    if (path === '/api/v1/data-room/import-by-slug/sharepoint/files') {
      return Response.json({ workflowId: 'imp-2', fileCount: 2, message: 'Import started' })
    }
    if (path === '/api/v1/data-room/imports') {
      return Response.json({
        items: [{ workflowId: 'imp-1', status: 'completed', totalFiles: 214, syncedFiles: 212, failedFiles: 2, endedAt: '2026-12-01T10:00:00Z' }],
        total: 1,
        hasMore: false,
      })
    }
    if (path === '/api/v1/data-room/import/status/imp-1') return Response.json(STATUS)
    throw new Error(`unrouted fetch: ${call.method} ${call.url}`)
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  process.stdout.write = realWrite
  process.env = { ...envBackup }
  setJsonMode(false)
  rmSync(tmp, { recursive: true, force: true })
})

function agent(): McpServer {
  return new McpServer(
    { name: 'mage-dataroom', version: '0.0.0' },
    buildTools({}, () => ({ client: new MageClient(API, 'mk_test'), roomId: 'room-1' })),
  )
}

async function ask(srv: McpServer, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const raw = await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
  return (JSON.parse(raw!) as { result: Record<string, unknown> }).result
}

async function call(srv: McpServer, name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const result = (await ask(srv, 'tools/call', { name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
  return { text: result.content[0]!.text, isError: result.isError }
}

async function printed(run: () => Promise<void>): Promise<string> {
  let text = ''
  process.stdout.write = ((chunk: string) => {
    text += chunk
    return true
  }) as typeof process.stdout.write
  try {
    await run()
  } finally {
    process.stdout.write = realWrite
  }
  return text
}

test('an agent sees the same tools with the same titles and inputs as on the remote server, the room optional here', async () => {
  const tools = (await ask(agent(), 'tools/list')).tools as { name: string; title?: string; inputSchema: Record<string, unknown> }[]
  const served = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema]))
  const titled = Object.fromEntries(tools.map((t) => [t.name, t.title]))

  for (const [name, tool] of Object.entries(shared)) {
    expect(served[name]).toEqual(withOptionalRoom(tool.inputSchema))
    expect(titled[name]).toBe(tool.title)
  }
  expect(tools.map((t) => t.name).filter((name) => !(name in shared))).toEqual(LOCAL_ONLY_BYTE_MOVERS)
  expect(served.list_documents!.required).toBeUndefined()
  expect(served.import_folders!.required).toEqual(['provider', 'folders'])
})

test('an agent finds a SharePoint folder by name, imports it into the room, and later reports what came in and what failed', async () => {
  const srv = agent()

  const found = JSON.parse((await call(srv, 'search_source', { provider: 'sharepoint', query: 'Diligence', kinds: 'folders' })).text)
  expect(found.hits[0].folder.id).toBe('fld-7')
  expect(found.note).toBeUndefined()
  expect(calls[0]!.url).toBe(`${API}/api/v1/data-room/search-by-slug/sharepoint?q=Diligence&kinds=folders`)

  const started = JSON.parse(
    (await call(srv, 'import_folders', {
      provider: 'sharepoint',
      folders: [{ folder_id: 'fld-7', folder_path: DILIGENCE.path }, { folder_id: 'fld-locked' }],
    })).text,
  )
  expect(started.note).toBe(FOLLOW_IMPORT)
  expect(started.folders).toEqual([
    { input: { folder_id: 'fld-7', folder_path: DILIGENCE.path }, result: { workflowId: 'imp-1', fileCount: 214, message: 'Import started' } },
    { input: { folder_id: 'fld-locked' }, error: 'This folder is a site. Open it and import a library.' },
  ])
  expect(JSON.parse(String(calls[1]!.body))).toEqual({
    projectId: 'room-1',
    folderId: 'fld-7',
    includeSubfolders: true,
    folderPath: DILIGENCE.path,
    folderName: null,
    destinationFolderPath: null,
  })

  const runs = JSON.parse((await call(srv, 'list_imports', {})).text)
  expect(runs.items[0]).toMatchObject({ workflowId: 'imp-1', syncedFiles: 212, failedFiles: 2 })
  expect(calls.at(-1)!.url).toBe(`${API}/api/v1/data-room/imports?project_id=room-1`)

  const result = JSON.parse((await call(srv, 'get_import', { import_id: 'imp-1' })).text)
  expect([result.syncedFiles, result.failures.map((f: { fileName: string }) => f.fileName)]).toEqual([212, ['Lease.pdf', 'Model.xlsm']])
})

test('an agent is told when more than one folder fits the name it searched for', async () => {
  const found = JSON.parse((await call(agent(), 'search_source', { provider: 'sharepoint', query: 'Dil' })).text)

  expect([found.hits.length, found.note]).toEqual([2, SEVERAL_RESULTS])
})

test('when SharePoint is not connected the agent reads why, and gets the link to connect it', async () => {
  connected = false
  const srv = agent()

  const refused = await call(srv, 'search_source', { provider: 'sharepoint', query: 'Diligence' })
  expect(refused).toEqual({ text: `${NOT_CONNECTED} ${CONNECT_LINK}`, isError: true })

  const link = JSON.parse((await call(srv, 'connect_source', { provider: 'sharepoint' })).text)
  expect(link).toEqual({ url: 'https://connect.example.com/sharepoint', note: AFTER_CONNECTING })
  expect(JSON.parse(String(calls.at(-1)!.body))).toEqual({ providerSlug: 'sharepoint' })
})

test('`mage import folders` starts one import per folder id, and `mage imports <id>` says what came in and names each file that did not', async () => {
  await importFoldersCommand('sharepoint', ['fld-7'], { to: 'Diligence' })
  expect(JSON.parse(String(calls[0]!.body))).toMatchObject({ projectId: 'room-1', folderId: 'fld-7', destinationFolderPath: 'Diligence' })

  const report = await printed(() => importsCommand('imp-1', {}))
  expect(report).toBe(
    '212 imported, 2 failed.\n  Lease.pdf: The file is password protected.\n  Model.xlsm: SharePoint would not release this file.\n',
  )

  setJsonMode(true)
  const asJson = await printed(() => importsCommand(undefined, { json: true }))
  expect(JSON.parse(asJson).items[0].workflowId).toBe('imp-1')
})

test('`mage import` names each folder and file it copies, one value per id, as the tools do', async () => {
  await printed(() =>
    importFoldersCommand('sharepoint', ['fld-7', 'fld-8'], { path: ['/ExampleCo/Diligence', '/ExampleCo/Tax'], name: ['Diligence', 'Tax'] }),
  )
  await printed(() => importFilesCommand('sharepoint', ['file-1', 'file-2'], { name: ['Lease.pdf', 'Model.xlsm'] }))

  const sent = calls.filter((c) => c.method === 'POST').map((c) => JSON.parse(String(c.body)) as Record<string, unknown>)
  expect(sent.slice(0, 2).map((body) => [body.folderId, body.folderPath, body.folderName])).toEqual([
    ['fld-7', '/ExampleCo/Diligence', 'Diligence'],
    ['fld-8', '/ExampleCo/Tax', 'Tax'],
  ])
  expect(sent[2]!.fileNames).toEqual({ 'file-1': 'Lease.pdf', 'file-2': 'Model.xlsm' })

  calls = []
  await expect(importFoldersCommand('sharepoint', ['fld-7', 'fld-8'], { path: ['/ExampleCo/Diligence'] })).rejects.toThrow(
    'Give one --path for each folder id, in the same order: 2 here, not 1.',
  )
  expect(calls).toEqual([])
})
