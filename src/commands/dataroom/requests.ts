import type { RequestChanges, RequestItem, RoomPerson } from '../../client'
import { buildContext, CliError } from '../../context'
import * as output from '../../output'
import { confirm } from '../../prompt'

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

/** Resolve a target (a request number such as `2.3`, or a request id) to exactly one request; a number two requests share is refused with both. */
export function resolveRequest(items: RequestItem[], target: string): RequestItem {
  const wanted = target.trim()
  const byId = items.find((i) => i.id === wanted)
  if (byId) return byId
  const matches = items.filter((i) => i.number === wanted || i.groupNumber === wanted)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    const choices = matches.map((i) => `  ${i.id}  ${itemLabel(i)}${groupNote(i)}`).join('\n')
    throw new CliError(`More than one request has the number ${wanted}. Use an id instead:\n${choices}`)
  }
  throw new CliError(
    `No request "${target}" on the Request List. Run \`mage requests\` to see the request numbers.`,
  )
}

function groupNote(item: RequestItem): string {
  if (!item.groupNumber) return ''
  if (!item.groupName) return ` · a group's number ${item.groupNumber}`
  const owner = item.groupName.endsWith('s') ? `${item.groupName}'` : `${item.groupName}'s`
  return ` · ${owner} ${item.groupNumber}`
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

function priorityText(item: RequestItem): string {
  switch (item.priority) {
    case 'Critical':
      return output.colors.red(item.priority)
    case 'High':
      return output.colors.yellow(item.priority)
    default:
      return output.colors.dim(item.priority)
  }
}

const PRIORITY_WORDS: Record<string, string> = {
  critical: 'critical',
  high: 'high',
  moderate: 'medium',
  medium: 'medium',
  low: 'low',
}

const STATUS_WORDS: Record<string, string> = {
  requested: 'requested',
  outstanding: 'outstanding',
  'in progress': 'partial',
  partial: 'partial',
  'under review': 'under_review',
  received: 'received',
  'not applicable': 'not_applicable',
}

/** The priority a word names, as the API takes it; `moderate` and `medium` are one priority. */
export function priorityFrom(word: string): string {
  const priority = PRIORITY_WORDS[word.trim().toLowerCase()]
  if (!priority) throw new CliError(`"${word}" is not a priority. Choose critical, high, moderate or low.`)
  return priority
}

/** The status a word names, as the API takes it. */
export function statusFrom(word: string): string {
  const status = STATUS_WORDS[word.trim().toLowerCase().replace(/[\s_-]+/g, ' ')]
  if (!status) {
    throw new CliError(
      `"${word}" is not a status. Choose requested, outstanding, "in progress", "under review", received or "not applicable".`,
    )
  }
  return status
}

const CLEARED = 'none'

function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value)
}

/** A date written as 2026-12-18. */
export function dayFrom(value: string): string {
  const day = value.trim()
  if (!isDay(day)) throw new CliError(`"${value}" is not a date. Write it like 2026-12-18.`)
  return day
}

/** A date written as 2026-12-18, or null for `none`. */
export function dayOrNone(value: string): string | null {
  const day = value.trim()
  if (day.toLowerCase() === CLEARED) return null
  if (!isDay(day)) throw new CliError(`"${value}" is not a date. Write it like 2026-12-18, or write none to clear it.`)
  return day
}

/** The one person on the room's team with this exact name, email or id; anyone else is refused with the people to choose from. */
export function resolveOwner(people: RoomPerson[], target: string): RoomPerson {
  const wanted = target.trim().toLowerCase()
  const team = people.filter((person) => person.dealTeam)
  const byId = team.find((person) => person.id === target.trim())
  if (byId) return byId
  const line = (person: RoomPerson) => `  ${[person.fullName, person.email].filter(Boolean).join('  ')}`
  const matches = team.filter(
    (person) => person.email.toLowerCase() === wanted || person.fullName.trim().toLowerCase() === wanted,
  )
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new CliError(
      `More than one person is named "${target}". Use an email instead:\n${matches.map(line).join('\n')}`,
    )
  }
  throw new CliError(`"${target}" can't own a request in this deal. Choose one of:\n${team.map(line).join('\n')}`)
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
      const group = item.groupNumber ? output.colors.dim(groupNote(item)) : ''
      output.out(`  ${output.colors.dim(number)}${item.title}  ${priorityText(item)}  ${statusText(item)}${docNote}${group}`)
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

const NEEDS_A_TITLE = 'A request needs a title.'

/** `mage requests add <title>`: add a request to the deal's Request List. */
export async function requestsAddCommand(
  title: string,
  opts: { section?: string; description?: string; priority?: string; apiUrl?: string; json?: boolean },
): Promise<void> {
  const name = title.trim()
  if (!name) throw new CliError(NEEDS_A_TITLE)
  const priority = opts.priority === undefined ? undefined : priorityFrom(opts.priority)
  const { client, roomId } = await buildContext(opts)
  const category = opts.section ? categoryFor(await client.listRequests(roomId), opts.section) : null
  const created = await client.createRequest(roomId, {
    title: name,
    description: opts.description?.trim() || undefined,
    category,
    priority,
  })

  if (opts.json) {
    output.printJson(created)
    return
  }
  output.success(`Added "${itemLabel(created)}" to ${created.section}.`)
}

/** What `mage requests edit` may change. */
export interface RequestEdits {
  title?: string
  description?: string
  section?: string
  priority?: string
  status?: string
  text?: string
  due?: string
  requestedOn?: string
  receivedOn?: string
  owner?: string
}

const NOTHING_TO_CHANGE =
  'Nothing to change. Pass --title, --description, --section, --priority, --status, --text, --due, --requested-on, --received-on or --owner.'

function worded(value: string, missing: string): string {
  const text = value.trim()
  if (!text) throw new CliError(missing)
  return text
}

function editsFrom(edits: RequestEdits): RequestChanges {
  const changes: RequestChanges = {}
  if (edits.title !== undefined) changes.title = worded(edits.title, NEEDS_A_TITLE)
  if (edits.description !== undefined) {
    changes.description = worded(edits.description, 'A request needs a description.')
  }
  if (edits.priority !== undefined) changes.priority = priorityFrom(edits.priority)
  if (edits.status !== undefined) changes.status = statusFrom(edits.status)
  if (edits.text !== undefined) changes.responseText = edits.text.trim()
  if (edits.due !== undefined) changes.dueDate = dayOrNone(edits.due)
  if (edits.requestedOn !== undefined) changes.requestedDay = dayFrom(edits.requestedOn)
  if (edits.receivedOn !== undefined) changes.receivedDay = dayOrNone(edits.receivedOn)
  return changes
}

/** `mage requests edit <request>`: change a request already on the Request List; what no option names stays as it is. */
export async function requestsEditCommand(
  target: string,
  opts: RequestEdits & { apiUrl?: string; json?: boolean },
): Promise<void> {
  const changes = editsFrom(opts)
  const section =
    opts.section === undefined ? undefined : worded(opts.section, 'Name the section to move the request to.')
  const owner =
    opts.owner === undefined ? undefined : worded(opts.owner, 'Name the owner, or write none for no owner.')
  if (Object.keys(changes).length === 0 && section === undefined && owner === undefined) {
    throw new CliError(NOTHING_TO_CHANGE)
  }

  const { client, roomId } = await buildContext(opts)
  const items = await client.listRequests(roomId)
  const item = resolveRequest(items, target)
  if (section !== undefined) changes.category = categoryFor(items, section)
  if (owner !== undefined) {
    changes.assignedToUserId =
      owner.toLowerCase() === CLEARED ? '' : resolveOwner(await client.listPeople(roomId), owner).id
  }
  if (opts.text !== undefined) changes.expected = { responseText: item.response }
  const updated = await client.changeRequest(roomId, item.id, changes)

  if (opts.json) {
    output.printJson(updated)
    return
  }
  output.success(`Updated "${itemLabel(updated)}".`)
}

function deleteQuestion(doomed: RequestItem[]): string {
  if (doomed.length === 1) {
    return `Delete request "${itemLabel(doomed[0]!)}"? You can't undo this.`
  }
  const lines = doomed.map((item) => `  "${itemLabel(item)}"`).join('\n')
  return `Delete all of these requests?\n${lines}\nYou can't undo this.`
}

/**
 * `mage requests rm <request...>`: delete requests from the Request List for good. Documents linked to them stay in the room.
 * Every target is resolved before any is deleted, so a typo deletes nothing.
 */
export async function requestsRmCommand(
  targets: string[],
  opts: { force?: boolean; apiUrl?: string; json?: boolean },
): Promise<void> {
  const { client, roomId } = await buildContext(opts)
  const items = await client.listRequests(roomId)
  const doomed = [...new Set(targets.map((target) => resolveRequest(items, target)))]

  await confirm(deleteQuestion(doomed), opts.force)

  if (doomed.length === 1) {
    const [only] = doomed as [RequestItem]
    await client.deleteRequest(roomId, only.id)
    if (opts.json) output.printJson(deletedRow(only))
    else output.success(`Deleted "${itemLabel(only)}".`)
    return
  }

  const results: unknown[] = []
  for (const item of doomed) {
    try {
      await client.deleteRequest(roomId, item.id)
      results.push(deletedRow(item))
      output.success(`Deleted "${itemLabel(item)}".`)
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      results.push({ id: item.id, number: item.number, title: item.title, error })
      output.failure(`"${itemLabel(item)}": ${error}`)
      process.exitCode = 1
    }
  }
  if (opts.json) output.printJson(results)
}

function deletedRow(item: RequestItem): Record<string, unknown> {
  return { deleted: item.id, number: item.number, title: item.title }
}
