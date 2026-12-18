import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path'
import { configDir } from '../../config'
import { CliError } from '../../context'
import { McpServer, type McpTool } from '../../mcp'
import { LINK_UPLOADS, withNote } from '../../tools/notes'
import { ROOM_INPUT_DESCRIPTION, roomOf } from '../../tools/schemas'
import { type KeyRoom, sharedTools } from '../../tools/shared'
import { cliVersion } from '../../version'
import { collectUploads, joinFolder, type UploadItem } from '../../walk'
import { documentFileName, safeLocalPath } from './download'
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

function isTaken(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function alreadyThere(path: string): string {
  return `"${path}" is already there, so it was left as it is. Choose another folder, or move that file first.`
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

/**
 * Build the tool set over a lazily-resolved key and chosen room. Resolution is
 * deferred to the first tool call (and cached) so the MCP handshake succeeds
 * even when the key is missing — the agent then gets a clean, actionable
 * message from the tool result instead of a dead server at startup.
 */
export function buildTools(
  opts: { apiUrl?: string },
  resolve: (o: { apiUrl?: string }) => KeyRoom | Promise<KeyRoom> = keyClient,
): McpTool[] {
  let cached: KeyRoom | null = null
  const context = async (): Promise<KeyRoom> => {
    cached ??= await resolve(opts)
    return cached
  }

  return [
    ...sharedTools(context),
    {
      name: 'upload_documents',
      title: 'Upload documents',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      description:
        "Uploads files or whole folders from this computer into a room, keeping their folder structure. Uploading a file the room already holds adds a copy of it, read once, in the folder it was sent to. Hidden files and folders, and the folder that holds Mage's own settings, are refused, and a folder's hidden entries are skipped. Returns each file's new document id.",
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute or relative paths to files or folders on this computer.',
          },
          folder: { type: 'string', description: 'Folder in the room to put them in, such as Financials/2025. Missing folders are created.' },
          room: { type: 'string', description: ROOM_INPUT_DESCRIPTION },
        },
        required: ['paths'],
        examples: [{ paths: ['./diligence'] }, { paths: ['./Charter.pdf'], folder: 'Corporate', room: '<id>' }],
      },
      handler: async (args) => {
        const paths = args.paths
        const items = agentUploads(paths, typeof args.folder === 'string' ? args.folder : null)
        const { client, roomId } = await context()
        const results = resultRows(await uploadAll(client, roomOf(args, roomId), items))
        const uploaded = results.filter((r) => r.ok).length
        return withNote({ uploaded, failed: results.length - uploaded, results }, LINK_UPLOADS, uploaded > 0)
      },
    },
    {
      name: 'download_document',
      title: 'Download a document',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      description:
        "Saves one document's file to a folder on this computer and returns the saved path. A file already there is never replaced: the call fails instead. A hidden folder, or the folder that holds Mage's own settings, is refused as the destination. The download is recorded in the room's activity. Fails when the person's access doesn't include downloading, and when a name matches more than one document.",
      inputSchema: {
        type: 'object',
        properties: {
          document: { type: 'string', description: 'The document, by id, name, or folder/name.' },
          destDir: { type: 'string', description: 'The folder on this computer to save into. Defaults to the current folder.' },
          room: { type: 'string', description: ROOM_INPUT_DESCRIPTION },
        },
        required: ['document'],
        examples: [{ document: 'Corporate/Charter.pdf' }, { document: '<id>', destDir: './review' }],
      },
      handler: async (args) => {
        const target = args.document
        if (typeof target !== 'string' || !target) throw new CliError('`document` is required.')
        const destDir = typeof args.destDir === 'string' && args.destDir ? args.destDir : '.'
        const refusal = offLimitsToAgent(realLocalPath(destDir))
        if (refusal === 'settings') {
          throw new CliError(`An agent can't download into the CLI's settings folder: "${destDir}". Choose another folder.`)
        }
        if (refusal === 'hidden') {
          throw new CliError(`An agent can't download into a hidden folder: "${destDir}". Choose another folder.`)
        }
        const { client, roomId } = await context()
        const docs = await client.listDocuments(roomOf(args, roomId))
        const doc = resolveDocument(docs, target)
        const safeName = safeLocalPath(null, documentFileName(doc)) || doc.id
        const root = resolvePath(destDir)
        const savedTo = join(destDir, safeName)
        if (resolvePath(savedTo) !== root && !resolvePath(savedTo).startsWith(root + sep)) {
          throw new CliError("That document's name can't be saved inside the chosen folder.")
        }
        if (isTaken(savedTo)) throw new CliError(alreadyThere(savedTo))
        const { url } = await client.getDocumentUrl(doc.id)
        const res = await fetch(url)
        if (!res.ok) throw new CliError(`Download failed (HTTP ${res.status}).`)
        mkdirSync(destDir, { recursive: true })
        try {
          writeFileSync(savedTo, new Uint8Array(await res.arrayBuffer()), { flag: 'wx' })
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new CliError(alreadyThere(savedTo))
          throw err
        }
        return { savedTo, documentId: doc.id, name: doc.name }
      },
    },
  ]
}

export async function mcpCommand(opts: { apiUrl?: string }): Promise<void> {
  const server = new McpServer({ name: 'mage-dataroom', version: cliVersion() }, buildTools(opts))
  process.stderr.write('mage MCP server listening on stdio (the key and room resolve from MAGE_API_KEY and MAGE_ROOM_ID on first tool call)\n')
  await server.serve(process.stdin, process.stdout)
}
