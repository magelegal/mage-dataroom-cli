import { ApiError, MageClient } from '../../client'
import type { QueryAnswer } from '../../client'
import { resolveSettings } from '../../config'
import { CliError, SIGN_IN_AGAIN } from '../../context'
import * as output from '../../output'

const MAX_CELL = 48
const REFUSED_WITH_A_REASON = [403, 404, 413, 422, 429, 503]

export const NO_SQL = 'Give one SQL SELECT statement, or - to read it from stdin.'

/** The flags `mage query` reads. */
export interface QueryOptions {
  apiUrl?: string
  json?: boolean
}

export interface QueryIo {
  readStdin?: () => Promise<string>
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

/** A refusal the server explains becomes that explanation; anything else stays an error. */
export function refusalOrError(err: unknown): unknown {
  if (err instanceof ApiError && REFUSED_WITH_A_REASON.includes(err.status)) return new CliError(err.detail)
  return err
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value)
  const flat = text.replace(/\s+/g, ' ')
  return flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL - 1)}…` : flat
}

/** An answer's rows as a padded table under its column names, nested values as compact JSON. */
export function tableLines(columns: string[], rows: unknown[][]): string[] {
  const cells = rows.map((row) => columns.map((_, i) => cell(row[i])))
  const widths = columns.map((c, i) => Math.max(c.length, ...cells.map((r) => r[i]!.length)))
  const line = (values: string[]) =>
    values
      .map((v, i) => (i === values.length - 1 ? v : v.padEnd(widths[i]!)))
      .join('  ')
      .trimEnd()
  return [output.colors.bold(line(columns)), ...cells.map(line)]
}

function printAnswer(answer: QueryAnswer, json: boolean): void {
  if (json) {
    output.printJson(answer)
    return
  }
  if (answer.rows.length === 0) output.info('No rows match.')
  else output.out(tableLines(answer.columns, answer.rows).join('\n'))
  if (answer.note) output.info(answer.note)
}

/**
 * `mage query "<sql>"`: one SQL SELECT statement over every room this
 * machine's key can open in its organization. `-` reads the statement from
 * stdin.
 */
export async function queryCommand(sql: string, opts: QueryOptions, io: QueryIo = {}): Promise<void> {
  const statement = (sql === '-' ? await (io.readStdin ?? readAllStdin)() : sql).trim()
  if (!statement) throw new CliError(NO_SQL)
  const settings = resolveSettings(opts)
  if (!settings.apiKey) {
    throw new CliError(
      settings.signedInBeforeMove ? SIGN_IN_AGAIN : 'Not logged in. Run `mage login`, or set MAGE_API_KEY for headless use.',
    )
  }
  let answer: QueryAnswer
  try {
    answer = await new MageClient(settings.baseUrl, settings.apiKey).query(statement)
  } catch (err) {
    throw refusalOrError(err)
  }
  printAnswer(answer, Boolean(opts.json))
}
