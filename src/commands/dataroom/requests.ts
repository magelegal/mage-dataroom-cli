import type { RequestItem } from '../../client'
import { buildContext, CliError } from '../../context'
import * as output from '../../output'

/** The Request List in its own order: by request number, unnumbered requests last. */
export function inListOrder(items: RequestItem[]): RequestItem[] {
  const rank = (item: RequestItem): number[] =>
    item.number ? item.number.split('.').map(Number) : [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  return [...items].sort((a, b) => {
    const [ag, ar] = rank(a)
    const [bg, br] = rank(b)
    return ag! - bg! || ar! - br! || a.title.localeCompare(b.title)
  })
}

/** Resolve a target (a request number such as `2.3`, or a request id) to exactly one request. */
export function resolveRequest(items: RequestItem[], target: string): RequestItem {
  const wanted = target.trim()
  const match = items.find((i) => i.id === wanted) ?? items.find((i) => i.number === wanted)
  if (match) return match
  throw new CliError(
    `No request "${target}" on the Request List. Run \`mage requests\` to see the request numbers.`,
  )
}

function statusText(item: RequestItem): string {
  switch (item.status) {
    case 'Received':
      return output.colors.green(item.status)
    case 'In progress':
      return output.colors.yellow(item.status)
    case 'Not applicable':
      return output.colors.dim(item.status)
    default:
      return item.status
  }
}

/** `mage requests`: the deal's Request List, grouped by section. */
export async function requestsCommand(opts: { apiUrl?: string; json?: boolean }): Promise<void> {
  const { client, roomId } = await buildContext(opts)
  const items = inListOrder(await client.listRequests(roomId))

  if (opts.json) {
    output.printJson(items)
    return
  }

  if (items.length === 0) {
    output.info('This deal has no Request List yet.')
    return
  }

  const bySection = new Map<string, RequestItem[]>()
  for (const item of items) {
    const list = bySection.get(item.section) ?? []
    list.push(item)
    bySection.set(item.section, list)
  }

  for (const [section, rows] of bySection) {
    output.out(output.colors.bold(section))
    for (const item of rows) {
      const number = (item.number ?? '—').padEnd(7)
      const docs = item.documentIds.length
      const docNote = docs > 0 ? output.colors.dim(` (${docs} document${docs === 1 ? '' : 's'})`) : ''
      output.out(`  ${output.colors.dim(number)}${item.title}  ${statusText(item)}${docNote}`)
    }
  }
  output.out('')
  output.out(output.colors.dim('Respond to a request with: mage requests respond <request> [files…] [--doc <document>] [--text <text>]'))
}

export function itemLabel(item: RequestItem): string {
  return item.number ? `${item.number} ${item.title}` : item.title
}

/**
 * The category to file a new request under: the category of the section the list
 * already shows by that name, or the name as given for a new section.
 */
export function categoryFor(items: RequestItem[], section: string | undefined): string | null {
  const wanted = section?.trim()
  if (!wanted) return null
  const existing = items.find((i) => i.section === wanted)
  return existing ? existing.category : wanted
}

/** Whether a response may mark this request Received, as the product allows. */
export function canBeMarkedReceived(item: RequestItem): boolean {
  return item.status !== 'Not applicable' && item.resolution === null
}

/** `mage requests add <title>`: add a request to the deal's Request List. */
export async function requestsAddCommand(
  title: string,
  opts: { section?: string; description?: string; apiUrl?: string; json?: boolean },
): Promise<void> {
  const name = title.trim()
  if (!name) throw new CliError('A request needs a title.')
  const { client, roomId } = await buildContext(opts)
  const category = opts.section ? categoryFor(await client.listRequests(roomId), opts.section) : null
  const created = await client.createRequest(roomId, {
    title: name,
    description: opts.description?.trim() || undefined,
    category,
  })

  if (opts.json) {
    output.printJson(created)
    return
  }
  output.success(`Added "${itemLabel(created)}" to ${created.section}.`)
}
