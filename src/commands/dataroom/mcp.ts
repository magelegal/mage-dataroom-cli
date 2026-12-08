import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path'
import { type DocumentSummary, QUERY_MAX_LIMIT } from '../../client'
import { configDir } from '../../config'
import { buildContext, CliError, type RunContext } from '../../context'
import { McpServer, type McpTool } from '../../mcp'
import { cliVersion } from '../../version'
import { collectUploads, joinFolder, type UploadItem } from '../../walk'
import { documentFileName, safeLocalPath } from './download'
import { categoryFor, inListOrder, resolveRequest } from './requests'
import { documentIdsFor, respondToItem } from './respond'
import { resolveDocument } from './rm'
import { uploadAll } from './transport'
import { resultRows } from './upload'
import { keyClient } from './use'

function realLocalPath(p: string): string {
  let head = resolvePath(p)
  const missing: string[] = []
  for (;;) {
    try {
      return join(realpathSync(head), ...missing)
    } catch {
      const parent = dirname(head)
      if (parent === head) return resolvePath(p)
      missing.unshift(basename(head))
      head = parent
    }
  }
}

function offLimitsToAgent(realPath: string): 'settings' | 'hidden' | null {
  const settings = realLocalPath(configDir())
  if (realPath === settings || realPath.startsWith(settings + sep)) return 'settings'
  if (realPath.split(sep).some((segment) => segment.startsWith('.'))) return 'hidden'
  return null
}

function agentUploads(paths: unknown, folder: string | null): UploadItem[] {
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === 'string')) {
    throw new CliError('`paths` must be a non-empty array of file or directory paths.')
  }
  const toFolder = joinFolder(folder)
  const items: UploadItem[] = []
  for (const p of paths) {
    let real: string
    try {
      real = realpathSync(p)
    } catch (err) {
      throw new CliError(`Cannot read "${p}": ${(err as Error).message}`)
    }
    const refusal = offLimitsToAgent(real)
    if (refusal === 'settings') {
      throw new CliError(`An agent can't upload the CLI's settings folder: "${p}".`)
    }
    if (refusal === 'hidden') {
      throw new CliError(`An agent can't upload hidden files or folders: "${p}". Use \`mage upload\`.`)
    }
    try {
      items.push(...collectUploads(real, toFolder, { skipHidden: true }))
    } catch (err) {
      throw new CliError(`Cannot read "${p}": ${(err as Error).message}`)
    }
  }
  if (items.length === 0) throw new CliError('No files found to upload.')
  return items
}

function summarize(doc: DocumentSummary) {
  return {
    id: doc.id,
    name: doc.name,
    folderPath: doc.folderPath,
    status: doc.status,
    indexNumber: doc.indexNumber,
  }
}

/**
 * Build the tool set over a lazily-resolved room context. Resolution is
 * deferred to the first tool call (and cached) so the MCP handshake succeeds
 * even when the key is missing — the agent then gets a clean, actionable
 * message from the tool result instead of a dead server at startup.
 */
export function buildTools(
  opts: { apiUrl?: string },
  resolve = buildContext,
  resolveKey: (o: { apiUrl?: string }) => KeyContext | Promise<KeyContext> = keyClient,
): McpTool[] {
  let cached: RunContext | null = null
  const context = async (): Promise<RunContext> => {
    cached ??= await resolve(opts)
    return cached
  }
  let cachedKey: KeyContext | null = null
  const keyContext = async (): Promise<KeyContext> => {
    cachedKey ??= await resolveKey(opts)
    return cachedKey
  }

  return [
    {
      name: 'list_documents',
      annotations: { readOnlyHint: true },
      description:
        'List the documents in the data room with their folder, processing status, and index number. Optionally scope to one folder (and its subfolders).',
      inputSchema: {
        type: 'object',
        properties: {
          folder: { type: 'string', description: 'Only documents in this folder path and beneath it' },
        },
      },
      handler: async (args) => {
        const { client, roomId } = await context()
        const docs = await client.listDocuments(roomId)
        const folder = typeof args.folder === 'string' ? joinFolder(args.folder) : null
        const filtered = folder
          ? docs.filter((d) => d.folderPath === folder || d.folderPath?.startsWith(`${folder}/`))
          : docs
        return { count: filtered.length, documents: filtered.map(summarize) }
      },
    },
    {
      name: 'upload_documents',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description:
        "Upload local files or whole directories into the data room, mirroring directory structure. Optionally place them in a folder. Running it again uploads the files again: a file the room already holds becomes a copy of it, read once, in the folder it was sent to. Hidden files and folders, and the CLI's settings folder, are refused, and a folder's hidden entries are skipped.",
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute or relative paths to files or directories on this machine',
          },
          folder: { type: 'string', description: 'Destination folder in the room (created as needed)' },
        },
        required: ['paths'],
      },
      handler: async (args) => {
        const paths = args.paths
        const items = agentUploads(paths, typeof args.folder === 'string' ? args.folder : null)
        const { client, roomId } = await context()
        const results = resultRows(await uploadAll(client, roomId, items))
        const uploaded = results.filter((r) => r.ok).length
        return { uploaded, failed: results.length - uploaded, results }
      },
    },
    {
      name: 'list_requests',
      annotations: { readOnlyHint: true },
      description:
        "List the deal's Request List: every request the company is asked to answer, in list order, with its number, title, section, status (Requested, In progress, Received or Not applicable) and the ids of the documents linked to it.",
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        const { client, roomId } = await context()
        const items = inListOrder(await client.listRequests(roomId))
        return { count: items.length, items }
      },
    },
    {
      name: 'create_request',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      description:
        "Add a request to the deal's Request List. Mage numbers it within its section and marks it Requested. Name a section as list_requests names it to file the request there; a name the list doesn't have starts a new section. Requires a key that can upload or organize.",
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The request\'s title, e.g. "Board Minutes"' },
          section: { type: 'string', description: 'The section to file it under, as list_requests names it' },
          description: { type: 'string', description: 'What the request asks for, in a sentence' },
        },
        required: ['title'],
      },
      handler: async (args) => {
        const title = typeof args.title === 'string' ? args.title.trim() : ''
        if (!title) throw new CliError('`title` is required.')
        const section = typeof args.section === 'string' ? args.section : undefined
        const description = typeof args.description === 'string' ? args.description.trim() : ''
        const { client, roomId } = await context()
        const category = section ? categoryFor(await client.listRequests(roomId), section) : null
        return client.createRequest(roomId, { title, description: description || undefined, category })
      },
    },
    {
      name: 'respond_to_request',
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description:
        "Respond to a request with new files from this machine, documents already in the data room, a written response, or any mix. The files are uploaded, then they and the documents are linked to the request, keeping what it already has; linking marks the request Received, as it does in Mage. A written response replaces the earlier one without changing the status, unless `received` is true. Requires a key that can upload or organize. Hidden files and folders, and the CLI's settings folder, are refused.",
      inputSchema: {
        type: 'object',
        properties: {
          request: { type: 'string', description: 'The request\'s number (e.g. "2.3") or id, from list_requests' },
          text: { type: 'string', description: 'The written response' },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Files or directories on this machine to upload and link to the request',
          },
          documents: {
            type: 'array',
            items: { type: 'string' },
            description: 'Documents already in the data room to link, each by id, name, or folder/name',
          },
          folder: { type: 'string', description: 'Folder for the uploaded files (created as needed)' },
          received: { type: 'boolean', description: 'The text answers the request: mark it Received' },
        },
        required: ['request'],
      },
      handler: async (args) => {
        const target = args.request
        if (typeof target !== 'string' || !target) throw new CliError('`request` is required.')
        const text = typeof args.text === 'string' ? args.text : undefined
        const files =
          args.paths === undefined ? [] : agentUploads(args.paths, typeof args.folder === 'string' ? args.folder : null)
        const documents = args.documents ?? []
        if (!Array.isArray(documents) || !documents.every((d) => typeof d === 'string')) {
          throw new CliError('`documents` must be an array of document ids, names, or folder/names.')
        }
        const { client, roomId } = await context()
        const [items, documentIds] = await Promise.all([
          client.listRequests(roomId),
          documentIdsFor(client, roomId, documents),
        ])
        const item = resolveRequest(items, target)
        const outcome = await respondToItem(client, roomId, item, {
          files,
          documentIds,
          text,
          markReceived: args.received === true,
        })
        const { item: answered, ...rest } = outcome
        return { request: answered, ...rest, uploads: resultRows(outcome.uploads) }
      },
    },
    {
      name: 'create_folder',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      description: 'Create an empty folder in the room (e.g. "01-Corporate/Charters"). Idempotent.',
      inputSchema: {
        type: 'object',
        properties: {
          folderPath: { type: 'string', description: 'Folder path to create' },
        },
        required: ['folderPath'],
      },
      handler: async (args) => {
        const folderPath = joinFolder(typeof args.folderPath === 'string' ? args.folderPath : null)
        if (!folderPath) throw new CliError('`folderPath` is required.')
        const { client, roomId } = await context()
        return client.createFolder(roomId, folderPath)
      },
    },
    {
      name: 'download_document',
      annotations: { readOnlyHint: false },
      description:
        "Download one document to a local directory and return the saved path. Requires a key that can download; every download lands on the deal's activity. A hidden folder, or the CLI's settings folder, is refused as the destination.",
      inputSchema: {
        type: 'object',
        properties: {
          document: { type: 'string', description: 'The document: by id, name, or folder/name' },
          destDir: { type: 'string', description: 'Local directory to save into (default: current directory)' },
        },
        required: ['document'],
      },
      handler: async (args) => {
        const target = args.document
        if (typeof target !== 'string' || !target) throw new CliError('`document` is required.')
        const chosen = typeof args.destDir === 'string' && args.destDir ? args.destDir : null
        const destDir = chosen ?? '.'
        if (chosen) {
          const refusal = offLimitsToAgent(realLocalPath(chosen))
          if (refusal === 'settings') {
            throw new CliError(`An agent can't download into the CLI's settings folder: "${destDir}". Choose another folder.`)
          }
          if (refusal === 'hidden') {
            throw new CliError(`An agent can't download into a hidden folder: "${destDir}". Choose another folder.`)
          }
        }
        const { client, roomId } = await context()
        const docs = await client.listDocuments(roomId)
        const doc = resolveDocument(docs, target)
        const { url } = await client.getDocumentUrl(doc.id)
        const res = await fetch(url)
        if (!res.ok) throw new CliError(`Download failed (HTTP ${res.status}).`)
        mkdirSync(destDir, { recursive: true })
        const safeName = safeLocalPath(null, documentFileName(doc)) || doc.id
        const root = resolvePath(destDir)
        const savedTo = join(destDir, safeName)
        if (resolvePath(savedTo) !== root && !resolvePath(savedTo).startsWith(root + sep)) {
          throw new CliError("That document's name can't be saved inside the chosen folder.")
        }
        writeFileSync(savedTo, new Uint8Array(await res.arrayBuffer()))
        return { savedTo, documentId: doc.id, name: doc.name }
      },
    },
    ...queryTools(keyContext),
  ]
}

type KeyContext = ReturnType<typeof keyClient>

const DEALS_PARAMETER = {
  description:
    'Which deals to read: "all" for every deal this key can open, or a list of deal ids. Leave it out to read the deal chosen with `mage use` or MAGE_ROOM_ID.',
  oneOf: [
    { type: 'string', enum: ['all'] },
    { type: 'array', items: { type: 'string' } },
  ],
}

const QUERY_OPERATIONS = ['find', 'count', 'distinct', 'aggregate', 'read'] as const

function dealsArgument(value: unknown, roomId: string | undefined): 'all' | string[] {
  if (value === 'all') return 'all'
  if (Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string' && id)) {
    return value as string[]
  }
  if (value !== undefined) throw new CliError('`deals` must be "all" or a non-empty list of deal ids.')
  if (!roomId) {
    throw new CliError('No deal is chosen for this key. Pass `deals`: "all", or a list of deal ids from the deals collection.')
  }
  return [roomId]
}

function objectArgument(value: unknown, name: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CliError(`\`${name}\` must be a JSON object.`)
  }
  return value as Record<string, unknown>
}

function numberArgument(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number') throw new CliError(`\`${name}\` must be a number.`)
  return value
}

function queryTools(keyContext: () => Promise<KeyContext>): McpTool[] {
  return [
    {
      name: 'query_schema',
      annotations: { readOnlyHint: true },
      description:
        'List what the query tool can read: each collection, its fields with their type and meaning, and how many rows have each field filled. A collection this key cannot open is marked unavailable, with the reason. Call this before query, and pick fields from what it returns.',
      inputSchema: { type: 'object', properties: { deals: DEALS_PARAMETER } },
      handler: async (args) => {
        const { client, roomId } = await keyContext()
        const page = await client.query({ operation: 'schema', deals: dealsArgument(args.deals, roomId) })
        return { collections: page.items }
      },
    },
    {
      name: 'query',
      annotations: { readOnlyHint: true },
      description: [
        "Read the deal data Mage holds, with MongoDB reads: find, count, distinct and aggregate over these collections, and read for a document's text.",
        '- documents: one row per document, with its type, title, parties, dates, signing status, index number and folder.',
        '- relationships: one row per relationship between two documents: document_id, the document it relates to (parent_document_id), and the relationship: amends, supplements, replaces or refers to.',
        '- folders: the data room folders.',
        "- requests: the deal's Request List.",
        '- parties: the parties Mage identified in the deal.',
        '- deals: the deals in scope, with id, name and when each was created.',
        '',
        'Call query_schema first to learn the fields. Filters match exact values and regular expressions are refused, so run distinct on a field to learn the values it holds before you filter on it. Every row carries project_id, the deal it belongs to. To go from one collection to another, take the ids one result returns and filter the next collection on them, or join in a single aggregate with $lookup, or $graphLookup to walk a chain of amendments. Join with localField and foreignField: a $lookup that matches with let and $expr reads the whole other collection for every row and runs out of time on a large room. A $lookup inside another $lookup\'s pipeline is refused, so joins go one level deep; $graphLookup follows a chain. Expressions can compare, count and do arithmetic on numbers and dates; operators that build new text or lists, such as $concat, $map and $reduce, are refused.',
        'To find the documents that use given words, run an aggregate on documents whose first stage is $search, in Atlas Search syntax. query_schema lists the paths a search can name and the operators each takes; path "text" is the words of each document. The hits come back as documents rows, best first, each with its rank (1 is the best). To count them, add $count after $search.',
        'Add highlight {"path": "text"} to the $search to get, on each hit, up to three passages that hold the words. It needs a key that can download, and each document it highlights lands on the deal\'s activity like opening it.',
        "read returns documents' text block by block (page, block, type, content). Its filter must name document_id, with up to 20 ids, and can narrow to a range of blocks or pages with $gte and $lte. It needs a key that can download, and each document it reads lands on the deal's activity like opening it.",
        'To answer from the text, search first, then read the hits worth reading in full.',
        'Results come in pages with total, hasMore and skip. While hasMore is true, call again with skip raised by the number of rows you received. A refusal names what is allowed: change the call to fit it.',
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: [...QUERY_OPERATIONS] },
          collection: {
            type: 'string',
            enum: ['documents', 'relationships', 'folders', 'requests', 'parties', 'deals'],
            description: 'The collection to read, or the one an aggregate starts from. Not used by read.',
          },
          filter: { type: 'object', description: 'A MongoDB filter, for find, count, distinct and read' },
          pipeline: {
            type: 'array',
            items: { type: 'object' },
            description: 'The aggregation stages, for aggregate. A $search stage goes first',
          },
          projection: { type: 'object', description: 'Which fields find returns' },
          sort: { type: 'object', description: 'The order find returns rows in' },
          field: { type: 'string', description: 'The field whose values distinct lists' },
          deals: DEALS_PARAMETER,
          skip: { type: 'number', description: 'Rows to skip, for the next page. Default 0' },
          limit: { type: 'number', description: `Rows per page, from 1 to ${QUERY_MAX_LIMIT}` },
        },
        required: ['operation'],
      },
      handler: async (args) => {
        const operation = args.operation
        if (typeof operation !== 'string' || !(QUERY_OPERATIONS as readonly string[]).includes(operation)) {
          throw new CliError(`\`operation\` must be one of ${QUERY_OPERATIONS.join(', ')}. For the fields, call query_schema.`)
        }
        if (args.pipeline !== undefined && !Array.isArray(args.pipeline)) {
          throw new CliError('`pipeline` must be an array of stages.')
        }
        const { client, roomId } = await keyContext()
        const skip = numberArgument(args.skip, 'skip') ?? 0
        const page = await client.query({
          operation: operation as (typeof QUERY_OPERATIONS)[number],
          deals: dealsArgument(args.deals, roomId),
          collection: typeof args.collection === 'string' ? args.collection : undefined,
          filter: objectArgument(args.filter, 'filter'),
          pipeline: args.pipeline as unknown[] | undefined,
          projection: objectArgument(args.projection, 'projection'),
          sort: objectArgument(args.sort, 'sort'),
          field: typeof args.field === 'string' ? args.field : undefined,
          skip,
          limit: numberArgument(args.limit, 'limit'),
        })
        return { total: page.total, hasMore: page.hasMore, skip, items: page.items }
      },
    },
  ]
}

export async function mcpCommand(opts: { apiUrl?: string }): Promise<void> {
  const server = new McpServer({ name: 'mage-dataroom', version: cliVersion() }, buildTools(opts))
  process.stderr.write('mage MCP server listening on stdio (the key and room resolve from MAGE_API_KEY and MAGE_ROOM_ID on first tool call)\n')
  await server.serve(process.stdin, process.stdout)
}
