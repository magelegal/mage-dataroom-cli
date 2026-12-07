import { buildContext, CliError } from '../../context'
import * as output from '../../output'
import { collectUploads, joinFolder, type UploadItem } from '../../walk'
import { uploadAll, type UploadResult } from './transport'

function label(item: UploadItem): string {
  return item.folderPath ? `${item.folderPath}/${item.filename}` : item.filename
}

/** Walk the given paths into upload items, refusing a path that can't be read. */
export function collectAll(paths: string[], toFolder: string | null): UploadItem[] {
  const items: UploadItem[] = []
  for (const p of paths) {
    try {
      items.push(...collectUploads(p, toFolder))
    } catch (err) {
      throw new CliError(`Cannot read "${p}": ${(err as Error).message}`)
    }
  }
  if (items.length === 0) throw new CliError('No files found to upload.')
  return items
}

/** Print one settled upload the way `mage upload` does. */
export function printSettled(result: UploadResult): void {
  if (result.ok) output.success(`${label(result.item)}  →  ${result.item.folderPath ?? 'Unsorted'}`)
  else output.failure(`${label(result.item)}  (${result.error})`)
}

/** The per-file rows `--json` prints. */
export function resultRows(results: UploadResult[]) {
  return results.map((r) => ({
    file: r.item.absPath,
    folder: r.item.folderPath,
    ok: r.ok,
    documentId: r.documentId,
    error: r.error,
  }))
}

export async function uploadCommand(
  paths: string[],
  opts: { to?: string; apiUrl?: string; json?: boolean },
): Promise<void> {
  const { client, roomId } = await buildContext(opts)
  const items = collectAll(paths, joinFolder(opts.to))

  output.info(`Uploading ${items.length} file${items.length === 1 ? '' : 's'}…`)
  const results = await uploadAll(client, roomId, items, printSettled)

  const uploaded = results.filter((r) => r.ok).length
  const failed = results.length - uploaded
  if (opts.json) output.printJson({ uploaded, failed, results: resultRows(results) })
  else output.info(`\nUploaded ${uploaded}/${results.length}${failed ? `, ${failed} failed` : ''}.`)
  if (failed) process.exitCode = 1
}
