import type { SourceEntry } from '../../client'
import * as output from '../../output'
import { SHARED_TOOLS } from '../../tools/schemas'
import { keyClient } from './use'

/** The cloud storage accounts Mage imports from, as the API names them. */
export const PROVIDERS = (SHARED_TOOLS.search_source!.inputSchema.properties!.provider!.enum as string[]).slice()

const PROVIDER_NAMES: Record<string, string> = {
  box: 'Box',
  dropbox: 'Dropbox',
  google_drive: 'Google Drive',
  onedrive: 'OneDrive',
  sharepoint: 'SharePoint',
}

export function providerName(provider: string): string {
  return PROVIDER_NAMES[provider] ?? provider
}

function entryLine(kind: 'folder' | 'file', entry: SourceEntry, shown: string): string {
  const label = kind === 'folder' ? 'folder' : 'file  '
  const note = entry.selectable === false ? output.colors.dim('  (browse it to import what is inside)') : ''
  return `${label}  ${shown}  ${output.colors.dim(entry.id)}${note}`
}

/** Search a connected source by name; print each match with its id. */
export async function sourcesSearchCommand(
  provider: string,
  query: string,
  opts: { kinds?: string; cursor?: string; apiUrl?: string; json?: boolean },
): Promise<void> {
  const { client } = keyClient(opts)
  const found = await client.searchSource(provider, { query, kinds: opts.kinds, cursor: opts.cursor })
  if (opts.json) {
    output.printJson(found)
    return
  }
  if (found.hits.length === 0) output.info(`Nothing in ${providerName(provider)} matches "${query}".`)
  for (const hit of found.hits) {
    const entry = hit.kind === 'folder' ? hit.folder : hit.file
    if (entry) output.out(entryLine(hit.kind, entry, entry.path || entry.name))
  }
  if (found.nextCursor) output.info(`For more matches, rerun with --cursor ${found.nextCursor}`)
}

/** List one folder of a connected source, or its top level. */
export async function sourcesBrowseCommand(
  provider: string,
  folderId: string | undefined,
  opts: { apiUrl?: string; json?: boolean },
): Promise<void> {
  const { client } = keyClient(opts)
  const folder = await client.browseSource(provider, folderId)
  if (opts.json) {
    output.printJson(folder)
    return
  }
  if (folder.folders.length === 0 && folder.files.length === 0) output.info('This folder is empty.')
  for (const f of folder.folders) output.out(entryLine('folder', f, `${f.name}/`))
  for (const f of folder.files) output.out(entryLine('file', f, f.name))
}

/** Print the link that connects a cloud storage account to Mage. */
export async function sourcesConnectCommand(provider: string, opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  const { client } = keyClient(opts)
  const link = await client.connectSource(provider)
  if (opts.json) {
    output.printJson(link)
    return
  }
  output.info(`Open this link and approve to connect ${providerName(provider)} to Mage:`)
  output.out(link.url)
}
