import { createWriteStream, mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { ApiError, type DocumentSummary, type MageClient } from '../../client'
import { buildContext, CliError } from '../../context'
import * as output from '../../output'
import { resolveDocument } from './rm'

const CONCURRENCY = 5

interface DownloadItem {
  doc: DocumentSummary
  relPath: string
}

interface DownloadResult {
  item: DownloadItem
  ok: boolean
  error?: string
}

/** A local-safe relative path from the room's folder tree + document name.

    The server stores folder paths and names as the user typed them — strip
    anything that could walk out of the destination directory ('..' segments,
    absolute prefixes, backslashes, drive colons) before touching the disk. */
export function safeLocalPath(folderPath: string | null, name: string): string {
  const parts: string[] = []
  for (const segment of (folderPath ?? '').split('/')) {
    const cleaned = segment.trim().replace(/^\.+/, '').replaceAll('\\', '_').replaceAll(':', '_')
    if (cleaned && cleaned !== '..') parts.push(cleaned)
  }
  const rawName = basename((name || '').replaceAll('\\', '/')).replace(/^\.+/, '')
  parts.push(rawName || 'document')
  return join(...parts)
}

/** The name a downloaded document is saved under: the file name the server
    serves when it sends one, else the document's name (older servers). */
export function documentFileName(doc: Pick<DocumentSummary, 'name' | 'fileName'>): string {
  return doc.fileName || doc.name
}

function dedupe(seen: Set<string>, path: string): string {
  if (!seen.has(path)) {
    seen.add(path)
    return path
  }
  const dot = basename(path).lastIndexOf('.')
  const dir = dirname(path)
  const base = basename(path)
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  for (let n = 2; ; n++) {
    const candidate = join(dir === '.' ? '' : dir, `${stem} (${n})${ext}`)
    if (!seen.has(candidate)) {
      seen.add(candidate)
      return candidate
    }
  }
}

function friendlyDownloadError(err: unknown): CliError | null {
  if (!(err instanceof ApiError) || err.status !== 403) return null
  if (err.detail.includes("can't download documents")) {
    return new CliError(
      "This API key can't download documents. Make a key that can under Settings, API keys, " +
        'or run `mage login` again to get one.',
    )
  }
  return null
}

async function fetchToFile(client: MageClient, item: DownloadItem, destRoot: string) {
  const { url } = await client.getDocumentUrl(item.doc.id)
  const res = await fetch(url)
  if (!res.ok || !res.body) {
    throw new Error(`file fetch failed (HTTP ${res.status})`)
  }
  const target = join(destRoot, item.relPath)
  mkdirSync(dirname(target), { recursive: true })
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(target))
}

async function printLink(client: MageClient, doc: DocumentSummary, json: boolean): Promise<void> {
  try {
    const link = await client.getDocumentUrl(doc.id)
    if (json) output.printJson(link)
    else output.out(link.url)
  } catch (err) {
    throw friendlyDownloadError(err) ?? err
  }
}

/**
 * `mage download [target] [dest]` — the inverse of `upload`.
 *
 * No target: the whole room, mirrored into `./<room-name>/`. A folder target
 * uses the same prefix semantics as `ls` and recurses. Anything else resolves
 * like `rm`'s target (id, name, or folder/name) and downloads one file.
 * `--link` prints a short-lived link to one document and saves nothing.
 */
export async function downloadCommand(
  target: string | undefined,
  dest: string | undefined,
  opts: { link?: boolean; apiUrl?: string; json?: boolean },
): Promise<void> {
  if (opts.link && !target) throw new CliError('Name one document to get its link.')
  if (opts.link && dest) throw new CliError('--link saves nothing. Leave out the destination.')
  const { client, roomId, roomName } = await buildContext(opts)
  const docs = await client.listDocuments(roomId)
  if (opts.link) {
    await printLink(client, resolveDocument(docs, target!), Boolean(opts.json))
    return
  }

  let selected: DocumentSummary[]
  let defaultDest: string
  let stripPrefix: string | null = null

  const normalized = target?.replace(/^\/+|\/+$/g, '').trim()
  const root = normalized === '.' ? '' : normalized
  if (!root) {
    selected = docs
    defaultDest = safeLocalPath(null, roomName || 'data-room')
  } else {
    const inFolder = docs.filter((d) => {
      const f = d.folderPath ?? ''
      return f === root || f.startsWith(root + '/')
    })
    if (inFolder.length > 0) {
      selected = inFolder
      stripPrefix = root
      defaultDest = safeLocalPath(null, root.split('/').at(-1)!)
    } else {
      const doc = resolveDocument(docs, root)
      selected = [doc]
      stripPrefix = doc.folderPath ?? null
      defaultDest = '.'
    }
  }

  if (selected.length === 0) {
    throw new CliError('Nothing to download. The room has no documents here.')
  }

  const destRoot = resolve(dest ?? defaultDest)
  const seen = new Set<string>()
  const items: DownloadItem[] = selected.map((doc) => {
    let folder = doc.folderPath ?? null
    if (stripPrefix && folder) {
      folder = folder === stripPrefix ? null : folder.slice(stripPrefix.length + 1)
    }
    return { doc, relPath: dedupe(seen, safeLocalPath(folder, documentFileName(doc))) }
  })

  output.info(`Downloading ${items.length} file${items.length === 1 ? '' : 's'} to ${destRoot}…`)

  const results: DownloadResult[] = []
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const batch = items.slice(i, i + CONCURRENCY)
    const settled = await Promise.allSettled(
      batch.map((item) => fetchToFile(client, item, destRoot)),
    )
    for (const [idx, settledItem] of settled.entries()) {
      const item = batch[idx]!
      if (settledItem.status === 'fulfilled') {
        results.push({ item, ok: true })
        output.success(item.relPath)
      } else {
        const friendly = friendlyDownloadError(settledItem.reason)
        if (friendly) throw friendly
        const error =
          settledItem.reason instanceof Error
            ? settledItem.reason.message
            : String(settledItem.reason)
        results.push({ item, ok: false, error })
        output.failure(`${item.relPath}  (${error})`)
      }
    }
  }

  const downloaded = results.filter((r) => r.ok).length
  const failed = results.length - downloaded
  if (!opts.json) {
    output.info(`\nDownloaded ${downloaded}/${results.length}${failed ? `, ${failed} failed` : ''}.`)
  }
  if (opts.json) {
    output.printJson({
      downloaded,
      failed,
      dest: destRoot,
      results: results.map((r) => ({
        documentId: r.item.doc.id,
        path: r.item.relPath,
        ok: r.ok,
        error: r.error,
      })),
    })
  }
  if (failed) process.exitCode = 1
}
