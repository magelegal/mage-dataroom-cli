import { ApiError, type Deleted, type DocumentSummary, FORCE_HINT, type MageClient } from '../../client'
import { buildContext, CliError } from '../../context'
import * as output from '../../output'
import { confirm } from '../../prompt'
import { joinFolder } from '../../walk'

/** What `mage rm` takes. `folder` and `yes` are the flags it had before `-r` and `-f`, and mean what they did then. */
export interface RmOptions {
  recursive?: boolean
  force?: boolean
  folder?: boolean
  yes?: boolean
  apiUrl?: string
  json?: boolean
}

type Doomed =
  | { kind: 'document'; target: string; doc: DocumentSummary }
  | { kind: 'folder'; target: string; path: string; documents: number | null; emptyOnly: boolean }

/**
 * Delete documents, and folders with `-r`, as Unix `rm` does. A document may be
 * named by its id, its name, or `folder/name` to disambiguate.
 * Every target is resolved before any is deleted, so a typo deletes nothing.
 */
export async function rmCommand(targets: string[], opts: RmOptions): Promise<void> {
  for (const target of targets) refuseTheWholeRoom(target)
  const { client, roomId } = await buildContext(opts)
  const doomed = withoutRepeats(
    opts.folder ? targets.map(emptyFolder) : await resolveAll(client, roomId, targets, opts),
  )

  await confirm(questionFor(doomed), opts.force || opts.yes)

  if (doomed.length === 1) {
    const [only] = doomed as [Doomed]
    const deleted = await deleteOne(client, roomId, only)
    if (opts.json) output.printJson(deleted)
    else sayDeleted(only, deleted)
    return
  }

  const results: unknown[] = []
  for (const each of doomed) {
    try {
      const deleted = await deleteOne(client, roomId, each)
      results.push({ target: each.target, ...deleted })
      sayDeleted(each, deleted)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      results.push({ target: each.target, error })
      output.failure(`${nameOf(each)}: ${error}`)
      process.exitCode = 1
    }
  }
  if (opts.json) output.printJson(results)
}

function refuseTheWholeRoom(target: string): void {
  if (/^[\s./\\]*$/.test(target)) {
    throw new CliError(`"${target}" would mean the whole room, and \`mage rm\` never deletes one. Name a document or a folder.`)
  }
}

function emptyFolder(target: string): Doomed {
  return { kind: 'folder', target, path: joinFolder(target)!, documents: null, emptyOnly: true }
}

async function resolveAll(
  client: MageClient,
  roomId: string,
  targets: string[],
  opts: RmOptions,
): Promise<Doomed[]> {
  const [docs, counts] = await Promise.all([client.listDocuments(roomId), client.folderDocumentCounts(roomId)])
  return targets.map((target) => resolveTarget(docs, counts, target, opts))
}

function resolveTarget(
  docs: DocumentSummary[],
  counts: Record<string, number>,
  target: string,
  opts: RmOptions,
): Doomed {
  const path = joinFolder(target)!
  const count = Object.hasOwn(counts, path) ? counts[path]! : null
  const matches = target.trim().endsWith('/') ? [] : matchingDocuments(docs, target)
  if (opts.recursive && count !== null && matches.length > 0) {
    throw new CliError(
      `"${target}" is both a folder and a document. For the folder, write "${path}/". ` +
        `For the document, use its id:\n${matches.map(documentLine).join('\n')}`,
    )
  }
  if (opts.recursive && count !== null) {
    return { kind: 'folder', target, path, documents: count, emptyOnly: Boolean(opts.yes) && !opts.force }
  }
  if (matches.length === 0 && count !== null) {
    throw new CliError(`"${path}" is a folder. Add -r to delete it${count > 0 ? ` and the ${documents(count)} in it` : ''}.`)
  }
  if (opts.recursive && matches.length === 0) {
    throw new CliError(`No document or folder matches "${target}". Run \`mage ls\` to see what's there.`)
  }
  return { kind: 'document', target, doc: resolveDocument(docs, target) }
}

function withoutRepeats(doomed: Doomed[]): Doomed[] {
  const folders = [...new Set(doomed.flatMap((each) => (each.kind === 'folder' ? [each.path] : [])))]
  const inside = (path: string | null) => folders.some((folder) => path === folder || path?.startsWith(`${folder}/`))
  const seen = new Set<string>()
  return doomed.filter((each) => {
    const key = each.kind === 'folder' ? `folder ${each.path}` : `document ${each.doc.id}`
    const goesWithAnother =
      each.kind === 'folder'
        ? folders.some((folder) => each.path.startsWith(`${folder}/`))
        : inside(each.doc.folderPath)
    if (goesWithAnother) output.info(`${nameOf(each)} is inside a folder you named, so it goes with that folder.`)
    if (seen.has(key) || goesWithAnother) return false
    seen.add(key)
    return true
  })
}

function nameOf(each: Doomed): string {
  return each.kind === 'folder' ? `folder "${each.path}"` : `"${each.doc.name}"`
}

function documents(count: number): string {
  return `${count} document${count === 1 ? '' : 's'}`
}

const FOR_A_SHORT_TIME = 'You can undo this for a short time.'

function questionFor(doomed: Doomed[]): string {
  if (doomed.length > 1) {
    const lines = doomed.map((each) =>
      each.kind === 'folder' && each.documents !== null
        ? `  ${nameOf(each)} and the ${documents(each.documents)} in it`
        : `  ${nameOf(each)}`,
    )
    return `Delete all of these?\n${lines.join('\n')}\n${FOR_A_SHORT_TIME}`
  }
  const [only] = doomed as [Doomed]
  if (only.kind === 'document') return `Delete document "${only.doc.name}"? ${FOR_A_SHORT_TIME}`
  if (only.emptyOnly) return `Delete folder "${only.path}"? Mage deletes it only if it holds no documents.`
  return `Delete folder "${only.path}", its subfolders and the ${documents(only.documents ?? 0)} in them? ${FOR_A_SHORT_TIME}`
}

async function deleteOne(client: MageClient, roomId: string, each: Doomed): Promise<Deleted> {
  if (each.kind === 'document') {
    const deleted = await client.deleteDocument(each.doc.id)
    return Object.assign({ deleted: each.doc.id, name: each.doc.name }, deleted)
  }
  try {
    return await client.deleteFolder(roomId, each.path, !each.emptyOnly)
  } catch (err) {
    throw err instanceof ApiError
      ? new ApiError(err.status, err.detail.replace(FORCE_HINT, `To delete them too, run: mage rm -r "${each.path}"`))
      : err
  }
}

function sayDeleted(each: Doomed, deleted: Deleted): void {
  const held = each.kind === 'folder' ? (deleted.documentCount ?? 0) : 0
  output.success(`Deleted ${nameOf(each)}${held > 0 ? ` and ${documents(held)}` : ''}.`)
  if (!deleted.deletionId || !deleted.undoForSeconds) return
  output.info(`To undo this in the next ${duration(deleted.undoForSeconds)}, run: mage undo ${deleted.deletionId}`)
}

function duration(seconds: number): string {
  const [count, unit] = seconds >= 60 ? [Math.floor(seconds / 60), 'minute'] : [seconds, 'second']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

/** `mage undo <deletion-id>`: put back what a delete took, while its undo still works. */
export async function undoCommand(deletionId: string, opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  const { client, roomId } = await buildContext(opts)
  const undone = await client.undoDelete(roomId, deletionId.trim())
  if (opts.json) {
    output.printJson(undone)
    return
  }
  const back = [
    ...(undone.folderCount > 0 ? [`${undone.folderCount} folder${undone.folderCount === 1 ? '' : 's'}`] : []),
    ...(undone.documentCount > 0 ? [documents(undone.documentCount)] : []),
  ]
  if (back.length === 0) output.warn('Nothing came back. Another delete took the same documents.')
  else output.success(`Put back ${back.join(' and ')}.`)
}

function matchingDocuments(docs: DocumentSummary[], target: string): DocumentSummary[] {
  const byId = docs.find((d) => d.id === target)
  if (byId) return [byId]

  const norm = target.replace(/^\/+/, '')
  const slash = norm.lastIndexOf('/')
  const wantFolder = slash >= 0 ? norm.slice(0, slash) : null
  const wantName = slash >= 0 ? norm.slice(slash + 1) : norm
  return docs.filter((d) => d.name === wantName && (wantFolder === null || (d.folderPath ?? '') === wantFolder))
}

function documentLine(doc: DocumentSummary): string {
  return `  ${doc.id}  ${doc.folderPath ? `${doc.folderPath}/` : ''}${doc.name}`
}

/** Resolve a target (id, name, or folder/name) to exactly one document. */
export function resolveDocument(docs: DocumentSummary[], target: string): DocumentSummary {
  const matches = matchingDocuments(docs, target)
  if (matches.length === 1) return matches[0]!
  if (matches.length === 0) {
    throw new CliError(`No document matches "${target}". Run \`mage ls\` to see what's there.`)
  }
  throw new CliError(
    `"${target}" matches ${matches.length} documents. Disambiguate with a folder path (folder/name) or the id:\n` +
      matches.map(documentLine).join('\n'),
  )
}
