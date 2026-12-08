import { ApiError, MageClient, QUERY_MAX_LIMIT } from '../../client'
import type { QueryOperation, QueryPage, QueryRequest, SchemaCollection } from '../../client'
import type { OrganizationKey } from '../../config'
import { resolveSettings } from '../../config'
import { CHOOSE_A_ROOM, CliError, SIGN_IN_AGAIN } from '../../context'
import * as output from '../../output'

const ORGANIZATIONS_AT_ONCE = 3
const MAX_CELL = 48

/** The flags every `mage query` subcommand reads. */
export interface QueryOptions {
  apiUrl?: string
  json?: boolean
  deals?: string
  orgs?: string
  sort?: string
  projection?: string
  limit?: string
  skip?: string
  allPages?: boolean
}

/** What a subcommand was given: the collection, distinct's field, and the
    filter or pipeline as JSON text (`-` to read it from stdin). */
export interface QueryArgs {
  collection?: string
  field?: string
  json?: string
}

export interface QueryIo {
  readStdin?: () => Promise<string>
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

/** Where `text` stops being JSON, as a character offset, or -1 when it is JSON. */
export function jsonErrorOffset(text: string): number {
  let i = 0
  const fail = (): never => {
    throw i
  }
  const space = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++
  }
  const word = (w: string) => (text.startsWith(w, i) ? (i += w.length) : fail())
  const string = () => {
    if (text[i] !== '"') fail()
    i++
    while (i < text.length && text[i] !== '"') {
      if (text.charCodeAt(i) < 0x20) fail()
      if (text[i] === '\\') {
        i++
        if (!'"\\/bfnrtu'.includes(text[i] ?? '')) fail()
      }
      i++
    }
    if (i >= text.length) fail()
    i++
  }
  const number = () => {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i))
    if (!m) fail()
    i += m![0].length
  }
  const items = (close: string, item: () => void) => {
    i++
    space()
    if (text[i] === close) return void i++
    for (;;) {
      space()
      item()
      space()
      if (text[i] === ',') i++
      else if (text[i] === close) return void i++
      else fail()
    }
  }
  const value = (): void => {
    space()
    const c = text[i]
    if (c === '{') {
      items('}', () => {
        string()
        space()
        if (text[i] !== ':') fail()
        i++
        value()
      })
    } else if (c === '[') items(']', value)
    else if (c === '"') string()
    else if (c === 't') word('true')
    else if (c === 'f') word('false')
    else if (c === 'n') word('null')
    else number()
  }
  try {
    value()
    space()
    if (i < text.length) fail()
    return -1
  } catch (at) {
    return at as number
  }
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    const at = Math.max(0, jsonErrorOffset(text))
    const before = text.slice(0, at).split('\n')
    const line = before.length
    const column = before[before.length - 1]!.length + 1
    const rest = text.slice(at, at + 20)
    throw new CliError(
      `The ${what} isn't valid JSON. The error is at line ${line}, column ${column}` +
        (rest ? `: ${rest}` : ', where the text ends') +
        '. JSON needs double quotes around every key and string.',
    )
  }
}

function jsonObject(text: string, what: string): Record<string, unknown> {
  const value = parseJson(text, what)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CliError(`The ${what} must be a JSON object, like {"name": "Stock Purchase Agreement"}.`)
  }
  return value as Record<string, unknown>
}

function wholeNumber(text: string | undefined, flag: string): number | undefined {
  if (text === undefined) return undefined
  if (!/^\d+$/.test(text.trim())) throw new CliError(`${flag} must be a whole number.`)
  return Number(text.trim())
}

async function requestFor(
  operation: QueryOperation,
  args: QueryArgs,
  opts: QueryOptions,
  io: QueryIo,
): Promise<Omit<QueryRequest, 'deals'>> {
  const json = args.json === '-' ? await (io.readStdin ?? readAllStdin)() : args.json
  if ((opts.sort || opts.projection) && operation !== 'find') {
    throw new CliError('--sort and --projection work with `mage query find`. In an aggregate, use $sort and $project.')
  }
  const request: Omit<QueryRequest, 'deals'> = {
    operation,
    limit: wholeNumber(opts.limit, '--limit'),
    skip: wholeNumber(opts.skip, '--skip'),
  }
  switch (operation) {
    case 'schema':
      return { operation }
    case 'find':
      return {
        ...request,
        collection: args.collection,
        filter: jsonObject(json ?? '{}', 'filter'),
        sort: opts.sort ? jsonObject(opts.sort, '--sort') : undefined,
        projection: opts.projection ? jsonObject(opts.projection, '--projection') : undefined,
      }
    case 'count':
      return { operation, collection: args.collection, filter: jsonObject(json ?? '{}', 'filter') }
    case 'distinct':
      return { ...request, collection: args.collection, field: args.field, filter: jsonObject(json ?? '{}', 'filter') }
    case 'aggregate': {
      const pipeline = parseJson(json ?? '[]', 'pipeline')
      if (!Array.isArray(pipeline)) {
        throw new CliError('The pipeline must be a JSON array of stages, like [{"$match": {}}].')
      }
      return { ...request, collection: args.collection, pipeline }
    }
    case 'read':
      if (!json) throw new CliError('Give a filter that names document_id, like {"document_id": "<id>"}.')
      return { ...request, filter: jsonObject(json, 'filter') }
  }
}

function dealsIn(org: OrganizationKey, deals: string | undefined, everyOrganization: boolean): 'all' | string[] {
  const wanted = deals?.trim() || 'current'
  if (wanted === 'all') return 'all'
  if (wanted === 'current') {
    if (org.roomId) return [org.roomId]
    throw new CliError(
      everyOrganization
        ? `No deal is chosen in this organization. Add --deals all, or run \`mage use <deal> --org "${org.name}"\`.`
        : CHOOSE_A_ROOM,
    )
  }
  const ids = wanted.split(',').map((id) => id.trim()).filter(Boolean)
  if (ids.length === 0) throw new CliError('--deals takes current, all, or deal ids separated by commas.')
  return ids
}

function refusalOrError(err: unknown): unknown {
  if (err instanceof ApiError && [403, 404, 413, 422, 429].includes(err.status)) return new CliError(err.detail)
  return err
}

const PAGED: QueryOperation[] = ['find', 'aggregate', 'distinct', 'read']

async function runIn(
  baseUrl: string,
  org: OrganizationKey,
  request: Omit<QueryRequest, 'deals'>,
  deals: 'all' | string[],
  allPages: boolean,
): Promise<QueryPage & { skip: number }> {
  const client = new MageClient(baseUrl, org.apiKey)
  const first = request.skip ?? 0
  try {
    if (!allPages || !PAGED.includes(request.operation)) {
      return { ...(await client.query({ ...request, deals })), skip: first }
    }
    const limit = request.limit ?? QUERY_MAX_LIMIT
    const items: Record<string, unknown>[] = []
    for (let skip = first; ; ) {
      const page = await client.query({ ...request, deals, skip, limit })
      items.push(...page.items)
      if (!page.hasMore || page.items.length === 0) return { items, total: page.total, hasMore: false, skip: first }
      skip += page.items.length
    }
  } catch (err) {
    throw refusalOrError(err)
  }
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
  const flat = text.replace(/\s+/g, ' ')
  return flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL - 1)}…` : flat
}

/** Rows as a padded table of their top-level keys, nested values as compact JSON. */
export function tableLines(rows: Record<string, unknown>[]): string[] {
  const columns: string[] = []
  for (const row of rows) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key)
  const cells = rows.map((row) => columns.map((c) => cell(row[c])))
  const widths = columns.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i]!.length)))
  const line = (values: string[]) =>
    values
      .map((v, i) => (i === values.length - 1 ? v : v.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd()
  return [output.colors.bold(line(columns)), ...cells.map(line)]
}

function isSchemaCollection(row: unknown): row is SchemaCollection {
  if (typeof row !== 'object' || row === null) return false
  const c = row as Partial<SchemaCollection>
  return typeof c.name === 'string' && typeof c.available === 'boolean' && Array.isArray(c.fields)
}

function schemaLines(collections: SchemaCollection[]): string[] {
  const lines: string[] = []
  for (const c of collections) {
    if (!c.available) {
      lines.push(`${output.colors.bold(c.name)}  n/a: ${c.unavailableReason ?? 'this key can’t open it'}`)
      continue
    }
    lines.push(`${output.colors.bold(c.name)}  ${output.colors.dim(c.description)}`)
    const rows = c.fields.map((f) => [f.name, f.type, `${f.filled}/${f.of}`, f.description])
    const widths = [0, 1, 2].map((i) => Math.max(...rows.map((r) => r[i]!.length)))
    for (const r of rows) lines.push(`  ${r.slice(0, 3).map((v, i) => v.padEnd(widths[i]!)).join('  ')}  ${r[3]}`)
    const paths = c.searchPaths ?? []
    if (paths.length > 0) {
      lines.push(`  ${output.colors.bold('$search paths')}`)
      const named = paths.map((p) => [p.path, p.operators.join(', '), p.description])
      const pathWidths = [0, 1].map((i) => Math.max(...named.map((r) => r[i]!.length)))
      for (const r of named) lines.push(`  ${r.slice(0, 2).map((v, i) => v.padEnd(pathWidths[i]!)).join('  ')}  ${r[2]}`)
    }
    lines.push('')
  }
  return lines
}

interface Answer {
  org: OrganizationKey
  page: QueryPage & { skip: number }
}

function printAnswers(operation: QueryOperation, answers: Answer[], everyOrganization: boolean, json: boolean): void {
  const tagged = (a: Answer) =>
    everyOrganization ? a.page.items.map((row) => ({ organization: a.org.name, ...row })) : a.page.items
  const rows = answers.flatMap(tagged)

  if (json) {
    output.printJson(rows)
    return
  }
  if (operation === 'schema') {
    for (const a of answers) {
      if (everyOrganization) output.out(output.colors.underline(a.org.name))
      output.out(schemaLines(a.page.items.flatMap((row) => (isSchemaCollection(row) ? [row] : []))).join('\n'))
    }
    return
  }
  if (operation === 'count' && !everyOrganization) {
    output.out(String(rows[0]?.count ?? 0))
    return
  }
  if (rows.length === 0) output.info('No rows match.')
  else output.out(tableLines(rows).join('\n'))

  for (const a of answers) {
    if (!a.page.hasMore) continue
    const shown = a.page.items.length
    const prefix = everyOrganization ? `${a.org.name}: ` : ''
    output.info(
      `${prefix}Showing rows ${a.page.skip + 1} to ${a.page.skip + shown} of ${a.page.total}. ` +
        `Add --skip ${a.page.skip + shown} for the next page, or --all-pages for every row.`,
    )
  }
}

function organizationsFor(opts: QueryOptions): { orgs: OrganizationKey[]; everyOrganization: boolean; baseUrl: string } {
  const settings = resolveSettings(opts)
  if (!settings.apiKey) {
    throw new CliError(
      settings.signedInBeforeMove
        ? SIGN_IN_AGAIN
        : 'Not logged in. Run `mage login`, or set MAGE_API_KEY and MAGE_ROOM_ID for headless use.',
    )
  }
  const scope = opts.orgs?.trim() || 'current'
  if (scope !== 'current' && scope !== 'all') throw new CliError('--orgs takes current or all.')
  if (scope === 'all') return { orgs: settings.organizations ?? [], everyOrganization: true, baseUrl: settings.baseUrl }
  const current: OrganizationKey = {
    id: settings.organizationId ?? '',
    name: settings.organizationName ?? '',
    apiKey: settings.apiKey,
    roomId: settings.roomId,
    roomName: settings.roomName,
  }
  return { orgs: [current], everyOrganization: false, baseUrl: settings.baseUrl }
}

/**
 * `mage query <operation>`: one read over the deals this machine's key can
 * open, in the current organization or, with `--orgs all`, in each one it is
 * signed in to (a few at a time; one that fails is reported and the rest
 * still print).
 */
export async function queryCommand(
  operation: QueryOperation,
  args: QueryArgs,
  opts: QueryOptions,
  io: QueryIo = {},
): Promise<void> {
  const { orgs, everyOrganization, baseUrl } = organizationsFor(opts)
  const request = await requestFor(operation, args, opts, io)
  const allPages = Boolean(opts.allPages)

  if (!everyOrganization) {
    const org = orgs[0]!
    const page = await runIn(baseUrl, org, request, dealsIn(org, opts.deals, false), allPages)
    printAnswers(operation, [{ org, page }], false, Boolean(opts.json))
    return
  }
  if (!['current', 'all'].includes(opts.deals?.trim() || 'current')) {
    throw new CliError('With --orgs all, --deals takes current or all. Deal ids belong to one organization.')
  }

  const answers: Answer[] = []
  let failed = 0
  for (let at = 0; at < orgs.length; at += ORGANIZATIONS_AT_ONCE) {
    const batch = orgs.slice(at, at + ORGANIZATIONS_AT_ONCE)
    const settled = await Promise.allSettled(
      batch.map(async (org) => ({ org, page: await runIn(baseUrl, org, request, dealsIn(org, opts.deals, true), allPages) })),
    )
    settled.forEach((result, i) => {
      if (result.status === 'fulfilled') answers.push(result.value)
      else {
        failed++
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
        output.printError(`${batch[i]!.name}: ${reason}`)
      }
    })
  }
  printAnswers(operation, answers, true, Boolean(opts.json))
  if (failed > 0) process.exitCode = 1
}
