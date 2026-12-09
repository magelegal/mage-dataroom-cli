import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { NO_SQL, queryCommand } from '../commands/dataroom/query'
import { saveConfig } from '../config'
import { setJsonMode } from '../output'

type Reply = (body: Record<string, unknown>, key: string) => Response

let tmp: string
let sent: Array<{ key: string; body: Record<string, unknown> }>
let reply: Reply
let stdout: string[]
let stderr: string[]
let spies: Array<ReturnType<typeof spyOn>>
const realFetch = globalThis.fetch
const envBackup = { ...process.env }

const API = 'https://api.example.com'

function signIn(organizations: Record<string, { name: string; apiKey: string; roomId?: string }>, current: string): void {
  saveConfig({ baseUrl: API, organizations, currentOrganization: current })
}

const CUT_NOTE =
  'Showing 1 of the 2,000 rows this SQL returned: this is not the whole answer. Count with count(*) before you give a total, aggregate, or page with ORDER BY … LIMIT/OFFSET, moving OFFSET on by 1 each time.'

function answer(columns: string[], rows: unknown[][], truncated = false, totalRows = rows.length): Response {
  const note = truncated ? CUT_NOTE : null
  return Response.json({ note, columns, rows, truncated, totalRows, shown: rows.length })
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mage-cli-query-'))
  process.env.XDG_CONFIG_HOME = tmp
  delete process.env.MAGE_API_KEY
  delete process.env.MAGE_ROOM_ID
  delete process.env.MAGE_API_URL
  process.exitCode = 0
  sent = []
  stdout = []
  stderr = []
  reply = () => answer([], [])
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe(`${API}/api/v1/query`)
    const key = (init?.headers as Record<string, string>)['X-API-Key']!
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    sent.push({ key, body })
    return reply(body, key)
  }) as typeof fetch
  spies = [
    spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout.push(String(chunk))
      return true
    }),
    spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk))
      return true
    }),
  ]
  signIn({ org_exampleco: { name: 'ExampleCo', apiKey: 'mk_live_a', roomId: 'room_seed' } }, 'org_exampleco')
})

afterEach(() => {
  for (const spy of spies) spy.mockRestore()
  setJsonMode(false)
  globalThis.fetch = realFetch
  process.env = { ...envBackup }
  process.exitCode = 0
  rmSync(tmp, { recursive: true, force: true })
})

test('a question goes to the server as SQL alone, with no room added, and its rows print as a table', async () => {
  reply = () =>
    answer(
      ['name', 'n', 'n'],
      [
        ['Stock Purchase Agreement', 2, { parties: ['ExampleCo', 'HolderA'] }],
        ['Side Letter', 1, null],
      ],
    )
  const sql = "SELECT name, count(*) AS n, 1 AS n FROM documents WHERE room_id = 'room_seed' GROUP BY name"

  await queryCommand(sql, {})

  expect(sent).toEqual([{ key: 'mk_live_a', body: { sql } }])
  const lines = stdout.join('').trimEnd().split('\n').map((line) => stripVTControlCharacters(line))
  expect(lines).toEqual([
    'name                      n  n',
    'Stock Purchase Agreement  2  {"parties":["ExampleCo","HolderA"]}',
    'Side Letter               1',
  ])
  expect(stderr.join('')).not.toContain('not the whole answer')
})

test('a question read from stdin prints the whole answer as JSON, and a cut answer prints the note that it is not the whole answer', async () => {
  reply = () => answer(['id'], [['doc_1']], true, 2000)
  setJsonMode(true)

  await queryCommand('-', { json: true }, { readStdin: async () => '  SELECT id FROM documents LIMIT 1\n' })
  setJsonMode(false)
  await queryCommand('SELECT id FROM documents', {})

  expect(sent.map((s) => s.body)).toEqual([{ sql: 'SELECT id FROM documents LIMIT 1' }, { sql: 'SELECT id FROM documents' }])
  expect(JSON.parse(stdout[0]!)).toEqual({
    note: CUT_NOTE,
    columns: ['id'],
    rows: [['doc_1']],
    truncated: true,
    totalRows: 2000,
    shown: 1,
  })
  expect(stripVTControlCharacters(stderr.join(''))).toContain(CUT_NOTE)
})

test("a refusal prints the server's own words, and an empty question asks for SQL without calling the server", async () => {
  const takesSql =
    'Mage now answers queries in SQL only. Update the Mage CLI (`npm i -g @magelegal/cli@latest`) or reconnect Mage in your assistant\'s settings.'
  reply = () => Response.json({ detail: takesSql }, { status: 422 })
  await expect(queryCommand('SELECT 1', {})).rejects.toThrow(takesSql)

  reply = () => Response.json({ detail: 'Rate limit exceeded' }, { status: 429, headers: { 'Retry-After': '12' } })
  await expect(queryCommand('SELECT 1', {})).rejects.toThrow(/^Too many queries\. Try again in 12 seconds\.$/)

  reply = () => Response.json({ detail: "Mage can't run queries right now. Try again shortly." }, { status: 503 })
  await expect(queryCommand('SELECT 1', {})).rejects.toThrow("Mage can't run queries right now. Try again shortly.")

  const asked = sent.length
  await expect(queryCommand('   ', {})).rejects.toThrow(NO_SQL)
  await expect(queryCommand('-', {}, { readStdin: async () => '\n' })).rejects.toThrow(NO_SQL)
  expect(sent).toHaveLength(asked)
})
