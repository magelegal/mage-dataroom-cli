import type { ImportRun, ImportStarted, ImportStatus } from '../../client'
import { buildContext, CliError } from '../../context'
import * as output from '../../output'
import { each } from '../../tools/shared'
import { joinFolder } from '../../walk'
import { keyClient } from './use'

const FOLLOW_UP = 'Check an import with `mage imports <import id>`.'

function started(run: ImportStarted): string {
  return `Importing ${run.fileCount} file${run.fileCount === 1 ? '' : 's'}. Import id: ${run.workflowId}`
}

function perId(ids: string[], values: string[] | undefined, option: string, kind: string): string[] | undefined {
  if (values && values.length !== ids.length) {
    throw new CliError(`Give one ${option} for each ${kind} id, in the same order: ${ids.length} here, not ${values.length}.`)
  }
  return values
}

/** Copy whole folders from a connected source into the deal in use: one import per folder. */
export async function importFoldersCommand(
  provider: string,
  folderIds: string[],
  opts: { to?: string; path?: string[]; name?: string[]; subfolders?: boolean; apiUrl?: string; json?: boolean },
): Promise<void> {
  const paths = perId(folderIds, opts.path, '--path', 'folder')
  const names = perId(folderIds, opts.name, '--name', 'folder')
  const { client, roomId } = await buildContext(opts)
  const into = joinFolder(opts.to)
  const at = new Map(folderIds.map((id, i) => [id, i]))
  const folders = await each(folderIds, (folderId) =>
    client.importFolder(provider, {
      projectId: roomId,
      folderId,
      includeSubfolders: opts.subfolders !== false,
      folderPath: paths?.[at.get(folderId)!] ?? null,
      folderName: names?.[at.get(folderId)!] ?? null,
      destinationFolderPath: into,
    }),
  )
  if (opts.json) {
    output.printJson({ folders })
    return
  }
  for (const outcome of folders) {
    if (outcome.error) output.failure(`${outcome.input}: ${outcome.error}`)
    else output.success(started(outcome.result as ImportStarted))
  }
  if (folders.some((o) => !o.error)) output.info(FOLLOW_UP)
  if (folders.some((o) => o.error)) process.exitCode = 1
}

/** Copy chosen files from a connected source into the deal in use, as one import. */
export async function importFilesCommand(
  provider: string,
  fileIds: string[],
  opts: { to?: string; name?: string[]; apiUrl?: string; json?: boolean },
): Promise<void> {
  const names = perId(fileIds, opts.name, '--name', 'file')
  const { client, roomId } = await buildContext(opts)
  const run = await client.importFiles(provider, {
    projectId: roomId,
    fileIds,
    fileNames: names ? Object.fromEntries(fileIds.map((id, i) => [id, names[i]!])) : null,
    destinationFolderPath: joinFolder(opts.to),
  })
  if (opts.json) {
    output.printJson(run)
    return
  }
  output.success(started(run))
  output.info(FOLLOW_UP)
}

function runLine(run: ImportRun): string {
  const when = (run.endedAt ?? run.firstStartedAt ?? '').slice(0, 10)
  let state: string
  if (run.status === 'completed') state = `${run.syncedFiles ?? 0} imported, ${run.failedFiles ?? 0} failed`
  else if (run.status === 'failed') state = `stopped${run.errorMessage ? `: ${run.errorMessage}` : ''}`
  else if (run.status === 'canceled') state = 'canceled'
  else state = 'no result yet'
  return `${run.workflowId}  ${output.colors.dim(when)}  ${state}`
}

function statusLines(status: ImportStatus): string[] {
  const skipped = status.skippedFiles > 0 ? `, ${status.skippedFiles} already in the data room` : ''
  const lines =
    status.status === 'running'
      ? [`Still running: ${status.syncedFiles} of ${status.totalFiles} files imported.`]
      : status.status === 'failed' && status.errorMessage
        ? [`This import stopped: ${status.errorMessage}`]
        : [`${status.syncedFiles} imported, ${status.failedFiles} failed${skipped}.`]
  for (const f of status.failures) lines.push(`  ${f.fileName}: ${f.reason}`)
  const unnamed = status.failedFiles - status.failures.length
  if (unnamed > 0) lines.push(`  and ${unnamed} more.`)
  return lines
}

/** The deal's recent imports, or one import's result with each file that did not come in. */
export async function importsCommand(importId: string | undefined, opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  if (importId) {
    const status = await keyClient(opts).client.getImport(importId)
    if (opts.json) output.printJson(status)
    else output.out(statusLines(status).join('\n'))
    return
  }
  const { client, roomId } = await buildContext(opts)
  const runs = await client.listImports(roomId)
  if (opts.json) {
    output.printJson(runs)
    return
  }
  if (runs.items.length === 0) {
    output.info('No imports into this deal yet.')
    return
  }
  output.out(runs.items.map(runLine).join('\n'))
}
