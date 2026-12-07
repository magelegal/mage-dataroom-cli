import type { MageClient, RequestItem } from '../../client'
import { buildContext, CliError } from '../../context'
import * as output from '../../output'
import { joinFolder, type UploadItem } from '../../walk'
import { canBeMarkedReceived, itemLabel, resolveRequest } from './requests'
import { resolveDocument } from './rm'
import { type UploadResult, uploadAll } from './transport'
import { collectAll, printSettled, resultRows } from './upload'

/** What a response did to its request: the request as it now stands, and what failed on the way. */
export interface ResponseOutcome {
  item: RequestItem
  uploads: UploadResult[]
  linked: string[]
  error?: string
}

/** What a response carries: local files to upload, documents already in the room, and text. */
export interface ItemResponse {
  files: UploadItem[]
  documentIds: string[]
  text?: string
  markReceived: boolean
}

/** Resolve each document target (id, name, or folder/name) to one id, once each. */
export async function documentIdsFor(client: MageClient, roomId: string, targets: string[]): Promise<string[]> {
  if (targets.length === 0) return []
  const docs = await client.listDocuments(roomId)
  return [...new Set(targets.map((t) => resolveDocument(docs, t).id))]
}

/**
 * Respond to a request the way a response in Mage does: upload the files, link
 * them with the documents named, which marks the request Received, then save the
 * written response. The text marks the request Received only when asked, as
 * "This note answers the request" does in Mage.
 */
export async function respondToItem(
  client: MageClient,
  roomId: string,
  item: RequestItem,
  response: ItemResponse,
  onSettled?: (result: UploadResult) => void,
): Promise<ResponseOutcome> {
  const text = response.text?.trim() ?? ''
  if (!text && response.files.length === 0 && response.documentIds.length === 0) {
    throw new CliError('A response needs files, documents, text, or any mix.')
  }
  if (response.markReceived && text && !canBeMarkedReceived(item)) {
    throw new CliError(
      `You can't mark "${itemLabel(item)}" Received: it is Not applicable, will not be produced, or is due at closing.`,
    )
  }

  let current = item
  const uploads = response.files.length > 0 ? await uploadAll(client, roomId, response.files, onSettled) : []
  const uploaded = uploads.filter((u) => u.ok).map((u) => u.documentId!)
  const toLink = [...new Set([...uploaded, ...response.documentIds])]
  if (response.files.length > 0 && toLink.length === 0) {
    return { item: current, uploads, linked: [], error: 'No file uploaded, so the CLI linked nothing.' }
  }
  if (toLink.length > 0) {
    try {
      current = await client.attachToRequest(roomId, item.id, toLink)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return { item: current, uploads, linked: [], error: `The CLI linked nothing (${reason}).` }
    }
  }
  if (text) {
    current = await client.respondToRequest(roomId, current, { text, markReceived: response.markReceived })
  }
  return { item: current, uploads, linked: toLink }
}

/** `mage requests respond <request> [files…] [--doc <document>…] [--text <text>]`. */
export async function requestsRespondCommand(
  target: string,
  paths: string[],
  opts: { doc?: string[]; text?: string; to?: string; received?: boolean; apiUrl?: string; json?: boolean },
): Promise<void> {
  const { client, roomId } = await buildContext(opts)
  const files = paths.length > 0 ? collectAll(paths, joinFolder(opts.to)) : []
  const [items, documentIds] = await Promise.all([
    client.listRequests(roomId),
    documentIdsFor(client, roomId, opts.doc ?? []),
  ])
  const item = resolveRequest(items, target)

  if (files.length > 0) output.info(`Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`)
  const outcome = await respondToItem(
    client,
    roomId,
    item,
    { files, documentIds, text: opts.text, markReceived: Boolean(opts.received) },
    printSettled,
  )
  const failed = outcome.uploads.filter((u) => !u.ok).length

  if (opts.json) {
    output.printJson({
      request: outcome.item,
      linked: outcome.linked,
      ...(outcome.error ? { error: outcome.error } : {}),
      results: resultRows(outcome.uploads),
    })
  } else if (outcome.error) {
    output.failure(outcome.error)
  } else {
    output.success(`Responded to "${itemLabel(outcome.item)}". Status: ${outcome.item.status}.`)
  }
  if (failed || outcome.error) process.exitCode = 1
}
