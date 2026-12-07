import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { requestsAddCommand, requestsCommand } from '../commands/dataroom/requests'
import { requestsRespondCommand } from '../commands/dataroom/respond'

const ENV_KEYS = ['MAGE_API_KEY', 'MAGE_ROOM_ID', 'MAGE_API_URL', 'XDG_CONFIG_HOME']
const API = 'https://api.example.com/api/v1'
const savedEnv: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch

interface WireItem {
  id: string
  title?: string
  description: string
  category?: string
  number?: { group: number; row: number }
  status: string
  responseText?: string
  fulfilledByDocumentIds: string[]
}

interface Call {
  method: string
  url: string
  headers: Record<string, string>
  body?: unknown
}

let dir: string
let calls: Call[]
let list: WireItem[]
let stderr: string[]
let stdout: string[]
let stderrSpy: ReturnType<typeof spyOn>
let stdoutSpy: ReturnType<typeof spyOn>

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

function wireItem(partial: Partial<WireItem> & { id: string }): WireItem {
  return { description: 'Provide this item', status: 'requested', fulfilledByDocumentIds: [], ...partial }
}

const DOCUMENTS = [
  { id: 'doc-charter', name: 'Charter.pdf', status: 'ready', folder_path: 'Corporate', created_at: '2026-01-01T00:00:00Z' },
  { id: 'doc-plan', name: 'Option Plan.pdf', status: 'ready', folder_path: 'Equity', created_at: '2026-01-01T00:00:00Z' },
]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mage-requests-test-'))
  writeFileSync(join(dir, 'bylaws.pdf'), 'bylaws')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.MAGE_API_KEY = 'mk_test'
  process.env.MAGE_ROOM_ID = 'room1'
  process.env.MAGE_API_URL = 'https://api.example.com'
  process.env.XDG_CONFIG_HOME = dir
  calls = []
  list = [
    wireItem({ id: 'req-plan', title: 'Equity Incentive Plan', category: 'equity-securities', number: { group: 2, row: 1 }, status: 'partial' }),
    wireItem({ id: 'req-bylaws', title: 'Bylaws', category: 'corporate', number: { group: 1, row: 2 }, status: 'outstanding' }),
    wireItem({ id: 'req-charter', title: 'Certificate of Incorporation', category: 'corporate-docs', number: { group: 1, row: 1 }, status: 'under_review', fulfilledByDocumentIds: ['doc-charter'] }),
    wireItem({ id: 'req-loans', description: 'Every loan agreement', category: 'debt-liabilities', number: { group: 3, row: 1 }, status: 'not_applicable' }),
  ]
  globalThis.fetch = (async (url: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const call: Call = { method: init?.method ?? 'GET', url: String(url), headers: init?.headers ?? {}, body: init?.body }
    calls.push(call)
    const path = call.url
    if (path.startsWith(`${API}/projects/room1/document-requests?`) && call.method === 'GET') {
      return json({ requests: list, total: list.length, skip: 0, limit: 500 })
    }
    const fulfill = path.match(/\/projects\/room1\/document-requests\/([^/]+)\/fulfill$/)
    if (fulfill && call.method === 'POST') {
      const item = list.find((i) => i.id === fulfill[1])!
      const { addDocumentIds } = JSON.parse(String(call.body)) as { addDocumentIds: string[] }
      return json({ ...item, status: 'received', fulfilledByDocumentIds: [...item.fulfilledByDocumentIds, ...addDocumentIds] })
    }
    if (path === `${API}/projects/room1/document-requests` && call.method === 'POST') {
      const body = JSON.parse(String(call.body)) as { title: string; description: string; category: string | null }
      return json(wireItem({ id: 'req-new', ...body, category: body.category ?? undefined, number: { group: 1, row: 3 } }))
    }
    const answer = path.match(/\/projects\/room1\/document-requests\/([^/]+)\/status$/)
    if (answer && call.method === 'PUT') {
      const item = list.find((i) => i.id === answer[1])!
      const body = JSON.parse(String(call.body)) as { responseText: string; status?: string }
      const attached = fulfills().length > 0 ? ['doc-bylaws'] : item.fulfilledByDocumentIds
      const status = body.status ?? (attached.length > 0 ? 'received' : item.status)
      return json({ ...item, status, responseText: body.responseText, fulfilledByDocumentIds: attached })
    }
    if (path.startsWith(`${API}/projects/room1/documents?`)) return json({ documents: DOCUMENTS, has_more: false })
    if (path.endsWith('/uploads/multipart/initiate?project_id=room1')) {
      return json({ upload_id: 'u1', chunk_size: 1024, total_parts: 1, presigned_urls: { '1': 'https://storage.example/u1' }, transfer_mode: 'multipart' })
    }
    if (path.startsWith('https://storage.example/')) return new Response(null, { status: 200, headers: { etag: '"e1"' } })
    if (path.endsWith('/uploads/multipart/u1/complete?project_id=room1')) return json({ document_id: 'doc-bylaws', status: 'processing' })
    throw new Error(`unexpected request ${call.method} ${path}`)
  }) as typeof fetch
  stderr = []
  stdout = []
  stderrSpy = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk))
    return true
  })
  stdoutSpy = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk))
    return true
  })
})

afterEach(() => {
  stderrSpy.mockRestore()
  stdoutSpy.mockRestore()
  globalThis.fetch = realFetch
  process.exitCode = 0
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '')

function printed(): string[] {
  return strip(stdout.join('')).split('\n').filter((line) => line.trim() !== '')
}

function fulfills(): Call[] {
  return calls.filter((c) => c.method === 'POST' && c.url.endsWith('/fulfill'))
}

test('mage requests lists every item by section, in list order, with its status in the product words', async () => {
  await requestsCommand({})

  expect(printed().slice(0, 8)).toEqual([
    'Corporate Documents',
    '  1.1    Certificate of Incorporation  Received (1 document)',
    '  1.2    Bylaws  Requested',
    'Equity & Securities',
    '  2.1    Equity Incentive Plan  In progress',
    'Debt & Liabilities',
    '  3.1    Every loan agreement  Not applicable',
    'Respond to a request with: mage requests respond <request> [files…] [--doc <document>] [--text <text>]',
  ])
  expect(calls[0]!.headers['X-API-Key']).toBe('mk_test')
})

test('mage requests --json gives the items as an array', async () => {
  await requestsCommand({ json: true })

  const items = JSON.parse(stdout.join('')) as { id: string; number: string; section: string; status: string }[]
  expect(items.map((i) => [i.number, i.id, i.section, i.status])).toEqual([
    ['1.1', 'req-charter', 'Corporate Documents', 'Received'],
    ['1.2', 'req-bylaws', 'Corporate Documents', 'Requested'],
    ['2.1', 'req-plan', 'Equity & Securities', 'In progress'],
    ['3.1', 'req-loans', 'Debt & Liabilities', 'Not applicable'],
  ])
})

test('respond attaches files it uploads and documents already in the room in one attach, then saves the text', async () => {
  await requestsRespondCommand('2.1', [join(dir, 'bylaws.pdf')], {
    doc: ['Equity/Option Plan.pdf', 'doc-charter'],
    text: 'Plan and charter linked.',
  })

  const [attach] = fulfills()
  expect(attach!.url).toBe(`${API}/projects/room1/document-requests/req-plan/fulfill`)
  expect(JSON.parse(String(attach!.body))).toEqual({
    addDocumentIds: ['doc-bylaws', 'doc-plan', 'doc-charter'],
    partial: false,
  })
  expect(sent('PUT', '/req-plan/status')).toEqual([{ responseText: 'Plan and charter linked.', expected: { responseText: null } }])
  expect(strip(stderr.join(''))).toContain('Responded to "2.1 Equity Incentive Plan". Status: Received.')
})

test('respond to an item that is not on the list says how to find one, and uploads and writes nothing', async () => {
  await expect(requestsRespondCommand('9.9', [join(dir, 'bylaws.pdf')], { doc: ['doc-plan'] })).rejects.toThrow(
    'No request "9.9" on the Request List. Run `mage requests` to see the request numbers.',
  )
  expect(calls.some((c) => c.method !== 'GET')).toBe(false)
})

test('respond with a document the room does not hold uploads and writes nothing', async () => {
  await expect(requestsRespondCommand('1.2', [join(dir, 'bylaws.pdf')], { doc: ['Missing.pdf'] })).rejects.toThrow(
    'No document matches "Missing.pdf"',
  )
  expect(calls.some((c) => c.method !== 'GET')).toBe(false)
})

function sent(method: string, suffix: string): Record<string, unknown>[] {
  return calls.filter((c) => c.method === method && c.url.endsWith(suffix)).map((c) => JSON.parse(String(c.body)))
}

test('add files a new item under the section the list already names, and prints it with --json', async () => {
  await requestsAddCommand('Board Minutes', { section: 'Corporate Documents', json: true })

  expect(sent('POST', '/projects/room1/document-requests')).toEqual([
    {
      title: 'Board Minutes',
      description: 'Board Minutes',
      category: 'corporate',
      practiceGroup: 'corporate',
      requestedByName: '',
      requestDirection: 'internal',
      requestedFrom: '',
    },
  ])
  const created = JSON.parse(stdout.join('')) as { number: string; section: string; status: string }
  expect([created.number, created.section, created.status]).toEqual(['1.3', 'Corporate Documents', 'Requested'])
})

test('a written response is saved over the response it replaces and leaves the status alone', async () => {
  await requestsRespondCommand('1.2', [], { text: 'Bylaws to follow after the board meets.' })

  expect(sent('PUT', '/req-bylaws/status')).toEqual([
    { responseText: 'Bylaws to follow after the board meets.', expected: { responseText: null } },
  ])
  expect(strip(stderr.join(''))).toContain('Responded to "1.2 Bylaws". Status: Requested.')
})

test('--received marks an item Received when the written response answers it', async () => {
  await requestsRespondCommand('1.2', [], { text: 'The bylaws were never amended.', received: true })

  expect(sent('PUT', '/req-bylaws/status')).toEqual([
    { responseText: 'The bylaws were never amended.', status: 'received', expected: { responseText: null } },
  ])
  expect(strip(stderr.join(''))).toContain('Status: Received.')
})

test('a response with files uploads and attaches them before it saves the text', async () => {
  await requestsRespondCommand('req-bylaws', [join(dir, 'bylaws.pdf')], { text: 'Signed copy attached.', json: true })

  expect(sent('POST', '/req-bylaws/fulfill')).toEqual([{ addDocumentIds: ['doc-bylaws'], partial: false }])
  expect(sent('PUT', '/req-bylaws/status')).toEqual([{ responseText: 'Signed copy attached.', expected: { responseText: null } }])
  const answered = JSON.parse(stdout.join('')) as { request: { status: string; response: string }; linked: string[] }
  expect([answered.request.status, answered.request.response, answered.linked]).toEqual([
    'Received',
    'Signed copy attached.',
    ['doc-bylaws'],
  ])
})

test('a response can never mark a Not applicable item Received, and writes nothing', async () => {
  await expect(requestsRespondCommand('3.1', [], { text: 'None.', received: true })).rejects.toThrow(
    'You can\'t mark "3.1 Every loan agreement" Received: it is Not applicable, will not be produced, or is due at closing.',
  )
  expect(calls.some((c) => c.method !== 'GET')).toBe(false)
})

test('a response with neither text nor files is refused', async () => {
  await expect(requestsRespondCommand('1.2', [], {})).rejects.toThrow('A response needs files, documents, text, or any mix.')
})
