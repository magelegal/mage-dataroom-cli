import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path'
import { configDir } from '../../config'
import { CliError } from '../../context'
import { McpServer, type McpTool } from '../../mcp'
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
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      description:
        "Upload local files or whole directories into the data room, mirroring directory structure. Optionally place them in a folder. Running it again uploads the files again: a file the room already holds becomes a copy of it, read once, in the folder it was sent to. Hidden files and folders, and the CLI's settings folder, are refused, and a folder's hidden entries are skipped. Returns each file's new document id, which respond_to_request takes to link it to a request.",
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Absolute or relative paths to files or directories on this machine',
          },
          folder: { type: 'string', description: 'Destination folder in the room (created as needed)' },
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
        return { uploaded, failed: results.length - uploaded, results }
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
