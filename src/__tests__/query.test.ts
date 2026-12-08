import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { queryCommand } from '../commands/dataroom/query'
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

function page(items: Record<string, unknown>[], total = items.length, hasMore = false): Response {
  return Response.json({ items, total, hasMore })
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
  reply = () => page([])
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

test('find sends the filter for the current deal and prints the rows as a table', async () => {
  reply = () =>
    page([
      { _id: 'doc_1', project_id: 'room_seed', name: 'Stock Purchase Agreement', parties: ['ExampleCo', 'HolderA'] },
      { _id: 'doc_2', project_id: 'room_seed', name: 'Side Letter' },
    ])

  await queryCommand(
    'find',
    { collection: 'documents', json: '{"detected_document_type": "stock_purchase_agreement"}' },
    { sort: '{"agreement_date": -1}', projection: '{"name": 1, "parties": 1}', limit: '20' },
  )

  expect(sent).toEqual([
    {
      key: 'mk_live_a',
      body: {
        operation: 'find',
        deals: ['room_seed'],
        collection: 'documents',
        filter: { detected_document_type: 'stock_purchase_agreement' },
        sort: { agreement_date: -1 },
        projection: { name: 1, parties: 1 },
        limit: 20,
      },
    },
  ])
  const lines = stdout.join('').trimEnd().split('\n')
  expect(lines).toHaveLength(3)
  expect(lines[0]).toMatch(/_id\s+project_id\s+name\s+parties/)
  expect(lines[1]).toContain('Stock Purchase Agreement  ["ExampleCo","HolderA"]')
  expect(lines[2]).toContain('Side Letter')
})

test('aggregate reads its pipeline from stdin, --deals all and a list of ids go to the server as given, and --json prints the rows', async () => {
  reply = () => page([{ _id: 'doc_1', project_id: 'room_seed', amendments: 2 }])
  const pipeline = '[{"$match": {"detected_document_type": "convertible_note"}}, {"$lookup": {"from": "relationships", "localField": "_id", "foreignField": "parent_document_id", "as": "amendments"}}]'
  setJsonMode(true)

  await queryCommand('aggregate', { collection: 'documents', json: '-' }, { deals: 'all', json: true }, {
    readStdin: async () => pipeline,
  })
  expect(JSON.parse(stdout.join(''))).toEqual([{ _id: 'doc_1', project_id: 'room_seed', amendments: 2 }])

  await queryCommand('distinct', { collection: 'documents', field: 'detected_document_type' }, {
    deals: 'room_seed, room_series_a',
    json: true,
  })

  expect(sent.map((s) => s.body)).toEqual([
    { operation: 'aggregate', deals: 'all', collection: 'documents', pipeline: JSON.parse(pipeline) },
    { operation: 'distinct', deals: ['room_seed', 'room_series_a'], collection: 'documents', field: 'detected_document_type', filter: {} },
  ])
})

test('--all-pages keeps asking with skip until hasMore is false, then prints every row', async () => {
  reply = (body) => {
    const skip = body.skip as number
    return skip < 4 ? page([{ _id: `doc_${skip}` }, { _id: `doc_${skip + 1}` }], 5, true) : page([{ _id: 'doc_4' }], 5, false)
  }

  await queryCommand('find', { collection: 'documents' }, { limit: '2', allPages: true, json: true })

  expect(sent.map((s) => [s.body.skip, s.body.limit])).toEqual([
    [0, 2],
    [2, 2],
    [4, 2],
  ])
  expect(JSON.parse(stdout.join('')).map((r: { _id: string }) => r._id)).toEqual(['doc_0', 'doc_1', 'doc_2', 'doc_3', 'doc_4'])
})

test('without --all-pages a partial page says how to get the next one', async () => {
  reply = () => page([{ _id: 'doc_0' }, { _id: 'doc_1' }], 7, true)

  await queryCommand('find', { collection: 'documents' }, { limit: '2', skip: '2' })

  expect(sent[0]!.body).toMatchObject({ skip: 2, limit: 2 })
  expect(stderr.join('')).toContain('Showing rows 3 to 4 of 7. Add --skip 4 for the next page, or --all-pages for every row.')
})

test('--orgs all asks each organization with its own key and deal; one that fails is reported and the rest still print', async () => {
  signIn(
    {
      org_exampleco: { name: 'ExampleCo', apiKey: 'mk_live_a', roomId: 'room_seed' },
      org_examplelaw: { name: 'ExampleLaw LLP', apiKey: 'mk_live_b', roomId: 'room_series_a' },
      org_examplefund: { name: 'ExampleFund', apiKey: 'mk_live_c' },
    },
    'org_exampleco',
  )
  reply = (_body, key) =>
    key === 'mk_live_b'
      ? Response.json({ detail: "You can't open one of these deals." }, { status: 404 })
      : page([{ _id: 'doc_1', project_id: 'room_seed', name: 'Charter' }])
  setJsonMode(true)

  await queryCommand('find', { collection: 'documents' }, { orgs: 'all', json: true })

  expect(sent.map((s) => [s.key, s.body.deals])).toEqual([
    ['mk_live_a', ['room_seed']],
    ['mk_live_b', ['room_series_a']],
  ])
  expect(JSON.parse(stdout.join(''))).toEqual([
    { organization: 'ExampleCo', _id: 'doc_1', project_id: 'room_seed', name: 'Charter' },
  ])
  expect(stderr.join('')).toContain("ExampleLaw LLP: You can't open one of these deals.")
  expect(stderr.join('')).toContain('ExampleFund: No deal is chosen in this organization. Add --deals all, or run `mage use <deal> --org "ExampleFund"`.')
  expect(process.exitCode).toBe(1)
})

test('a query with no deal chosen asks for one unless it covers every deal', async () => {
  signIn({ org_exampleco: { name: 'ExampleCo', apiKey: 'mk_live_a' } }, 'org_exampleco')

  await expect(queryCommand('find', { collection: 'documents' }, {})).rejects.toThrow('No deal is chosen yet.')
  expect(sent).toEqual([])

  await queryCommand('count', { collection: 'documents', json: '{"detected_document_type": "convertible_note"}' }, { deals: 'all' })
  expect(sent[0]!.body).toEqual({
    operation: 'count',
    deals: 'all',
    collection: 'documents',
    filter: { detected_document_type: 'convertible_note' },
  })
})

test('bad JSON, a limit over the cap, a refusal and a rate limit each come back as a message saying what to do', async () => {
  await expect(queryCommand('find', { collection: 'documents', json: '{"name": "Charter",}' }, {})).rejects.toThrow(
    "The filter isn't valid JSON. The error is at line 1, column 20: }",
  )
  await expect(queryCommand('find', { collection: 'documents' }, { limit: '501' })).rejects.toThrow(
    'The limit must be a whole number from 1 to 500.',
  )
  const ids = Array.from({ length: 501 }, (_, i) => `doc_${i}`)
  await expect(
    queryCommand('find', { collection: 'documents', json: JSON.stringify({ _id: { $in: ids } }) }, {}),
  ).rejects.toThrow('A list in this query has 501 entries, and a list can hold at most 500. Split it across several queries.')
  const longName = 'Stock Purchase Agreement '.repeat(11_000)
  await expect(
    queryCommand('find', { collection: 'documents', json: JSON.stringify({ name: longName }) }, {}),
  ).rejects.toThrow('This query is 269 KB, and a query can be at most 256 KB. Split it across several queries.')
  expect(sent).toEqual([])

  reply = () => Response.json({ detail: 'The $out stage is not allowed. Allowed stages: $match, $lookup, $project.' }, { status: 422 })
  await expect(queryCommand('aggregate', { collection: 'documents', json: '[{"$out": "copy"}]' }, {})).rejects.toThrow(
    /^The \$out stage is not allowed\. Allowed stages: \$match, \$lookup, \$project\.$/,
  )

  reply = () => Response.json({ detail: 'Rate limit exceeded' }, { status: 429, headers: { 'Retry-After': '12' } })
  await expect(queryCommand('find', { collection: 'documents' }, {})).rejects.toThrow(
    /^Too many queries\. Try again in 12 seconds\.$/,
  )

  reply = () => Response.json({ detail: 'This key can view documents but not read their text.' }, { status: 403 })
  await expect(queryCommand('read', { json: '{"document_id": {"$in": ["doc_1"]}}' }, {})).rejects.toThrow(
    /^This key can view documents but not read their text\.$/,
  )
  expect(sent.at(-1)!.body).toEqual({ operation: 'read', deals: ['room_seed'], filter: { document_id: { $in: ['doc_1'] } } })
})

test('read sends a block range for one document, pages through its blocks, and asks for a filter that names document_id', async () => {
  reply = (body) =>
    (body.skip as number) === 0
      ? page(
          [
            { _id: 'doc_1#40', document_id: 'doc_1', project_id: 'room_seed', page: 7, block: 40, type: 'text', content: 'Section 6.2 Change of Control.' },
            { _id: 'doc_1#41', document_id: 'doc_1', project_id: 'room_seed', page: 7, block: 41, type: 'text', content: 'HolderA may require ExampleCo to redeem.' },
          ],
          3,
          true,
        )
      : page([{ _id: 'doc_1#42', document_id: 'doc_1', project_id: 'room_seed', page: 8, block: 42, type: 'text', content: 'Notices.' }], 3, false)

  await queryCommand('read', { json: '{"document_id": "doc_1", "block": {"$gte": 40, "$lte": 42}}' }, { limit: '2', allPages: true, json: true })

  expect(sent.map((s) => s.body)).toEqual([
    { operation: 'read', deals: ['room_seed'], filter: { document_id: 'doc_1', block: { $gte: 40, $lte: 42 } }, skip: 0, limit: 2 },
    { operation: 'read', deals: ['room_seed'], filter: { document_id: 'doc_1', block: { $gte: 40, $lte: 42 } }, skip: 2, limit: 2 },
  ])
  expect(JSON.parse(stdout.join('')).map((r: { block: number }) => r.block)).toEqual([40, 41, 42])

  await expect(queryCommand('read', {}, {})).rejects.toThrow('Give a filter that names document_id, like {"document_id": "<id>"}.')
  expect(sent).toHaveLength(2)
})

test('an aggregate that starts with $search goes to the server as written and prints its hits as a table', async () => {
  reply = () =>
    page([
      { _id: 'doc_1', name: 'Stock Purchase Agreement', rank: 1 },
      { _id: 'doc_2', name: 'Side Letter', rank: 2 },
    ])
  const pipeline = [
    { $search: { phrase: { query: 'change of control', path: 'text' } } },
    { $project: { name: 1, rank: 1 } },
  ]

  await queryCommand('aggregate', { collection: 'documents', json: JSON.stringify(pipeline) }, {})

  expect(sent[0]!.body).toEqual({ operation: 'aggregate', deals: ['room_seed'], collection: 'documents', pipeline })
  const lines = stdout.join('').trimEnd().split('\n')
  expect(lines[0]).toMatch(/_id\s+name\s+rank/)
  expect(lines[1]).toMatch(/doc_1\s+Stock Purchase Agreement\s+1$/)
})

test('schema lists each collection with its fields and the paths a $search can name, and an n/a line for one this key cannot open', async () => {
  reply = () =>
    page([
      {
        name: 'documents',
        description: 'One row per document',
        available: true,
        unavailableReason: null,
        fields: [{ name: 'detected_document_type', type: 'string', description: 'The document type', filled: 41, of: 42 }],
        searchPaths: [
          { path: 'text', operators: ['exists', 'phrase', 'text'], description: "The document's words." },
          { path: 'is_legal_contract', operators: ['equals', 'exists', 'in'], description: 'true when the document is an agreement.' },
        ],
      },
      { name: 'folders', description: 'Folders', available: false, unavailableReason: 'you can see only some folders in this deal', fields: [] },
    ])

  await queryCommand('schema', {}, {})

  expect(sent[0]!.body).toEqual({ operation: 'schema', deals: ['room_seed'] })
  const text = stripVTControlCharacters(stdout.join(''))
  expect(text).toMatch(/detected_document_type\s+string\s+41\/42\s+The document type/)
  expect(text).toContain('$search paths')
  expect(text).toMatch(/text\s+exists, phrase, text\s+The document's words\./)
  expect(text).toMatch(/is_legal_contract\s+equals, exists, in\s+true when the document is an agreement\./)
  expect(text).toContain('folders  n/a: you can see only some folders in this deal')
})
