import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { peopleCommand } from '../commands/dataroom/people'
import {
  requestsAddCommand,
  requestsCommand,
  requestsEditCommand,
  requestsRmCommand,
} from '../commands/dataroom/requests'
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
  groupNumber?: { group: number; row: number }
  groupName?: string
  priority: string
  status: string
  responseText?: string
  fulfilledByDocumentIds: string[]
  dueDate?: string | null
  assignedToName?: string | null
}

interface Call {
  method: string
  url: string
  headers: Record<string, string>
  body?: unknown
}

const PEOPLE = [
  { id: 'user-jordan', fullName: 'Jordan Lee', email: 'jordan@example.com', dealTeam: true },
  { id: 'user-sam', fullName: 'Sam Park', email: 'sam@example.com', dealTeam: true },
  { id: 'user-sam-2', fullName: 'Sam Park', email: 'spark@example.com', dealTeam: true },
  { id: 'user-gale', fullName: 'Gale Founder', email: 'gale@example.com', dealTeam: false },
]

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
  return { description: 'Provide this item', status: 'requested', priority: 'medium', fulfilledByDocumentIds: [], ...partial }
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
    wireItem({ id: 'req-bylaws', title: 'Bylaws', category: 'corporate', number: { group: 1, row: 2 }, status: 'outstanding', priority: 'high' }),
    wireItem({ id: 'req-charter', title: 'Certificate of Incorporation', category: 'corporate-docs', number: { group: 1, row: 1 }, status: 'under_review', priority: 'critical', fulfilledByDocumentIds: ['doc-charter'] }),
    wireItem({ id: 'req-loans', description: 'Every loan agreement', category: 'debt-liabilities', number: { group: 3, row: 1 }, status: 'not_applicable', priority: 'low' }),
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
    if (path === `${API}/invitations/projects/room1/collaborators`) return json(PEOPLE)
    const edit = path.match(/\/projects\/room1\/document-requests\/([^/]+)$/)
    if (edit && call.method === 'PUT') {
      return json({ ...list.find((i) => i.id === edit[1])!, ...JSON.parse(String(call.body)) })
    }
    if (edit && call.method === 'DELETE') {
      if (!list.some((i) => i.id === edit[1])) return Response.json({ detail: 'Document request not found' }, { status: 404 })
      list = list.filter((i) => i.id !== edit[1])
      return new Response(null, { status: 204 })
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

test('mage requests lists every item by section, in list order, with its priority and status in the product words', async () => {
  await requestsCommand({})

  expect(printed().slice(0, 8)).toEqual([
    'Corporate Documents',
    '  1.1    Certificate of Incorporation  Critical  Received (1 document)',
    '  1.2    Bylaws  High  Requested',
    'Equity & Securities',
    '  2.1    Equity Incentive Plan  Moderate  In progress',
    'Debt & Liabilities',
    '  3.1    Every loan agreement  Low  Not applicable',
    'Respond to a request with: mage requests respond <request> [files…] [--doc <document>] [--text <text>]',
  ])
  expect(calls[0]!.headers['X-API-Key']).toBe('mk_test')
})

test('mage requests --json gives the items as an array', async () => {
  await requestsCommand({ json: true })

  const items = JSON.parse(stdout.join('')) as { id: string; number: string; section: string; priority: string; status: string }[]
  expect(items.map((i) => [i.number, i.id, i.section, i.priority, i.status])).toEqual([
    ['1.1', 'req-charter', 'Corporate Documents', 'Critical', 'Received'],
    ['1.2', 'req-bylaws', 'Corporate Documents', 'High', 'Requested'],
    ['2.1', 'req-plan', 'Equity & Securities', 'Moderate', 'In progress'],
    ['3.1', 'req-loans', 'Debt & Liabilities', 'Low', 'Not applicable'],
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

test('the host sees the number a group knows each of its requests by', async () => {
  list.push(wireItem({ id: 'req-buyer', title: 'Buyer charter', category: 'corporate-docs', number: { group: 1, row: 3 }, groupNumber: { group: 1, row: 1 } }))

  await requestsCommand({})

  expect(printed()).toContain("  1.3    Buyer charter  Moderate  Requested · a group's number 1.1")
})

test("the host sees a group's request by the group's name and number, the way the screen shows it", async () => {
  list.push(wireItem({ id: 'req-buyer', title: 'Buyer charter', category: 'corporate-docs', number: { group: 1, row: 3 }, groupNumber: { group: 1, row: 1 }, groupName: 'Buyer A' }))
  list.push(wireItem({ id: 'req-partners', title: 'Partners charter', category: 'corporate-docs', number: { group: 1, row: 4 }, groupNumber: { group: 1, row: 1 }, groupName: 'ExampleCo Partners' }))

  await requestsCommand({})

  expect(printed()).toContain("  1.3    Buyer charter  Moderate  Requested · Buyer A's 1.1")
  expect(printed()).toContain("  1.4    Partners charter  Moderate  Requested · ExampleCo Partners' 1.1")
})

test("respond to a number the room's own and a group's request share refuses, naming both, and writes nothing", async () => {
  list.push(wireItem({ id: 'req-buyer', title: 'Buyer charter', category: 'corporate-docs', number: { group: 1, row: 3 }, groupNumber: { group: 1, row: 1 }, groupName: 'Buyer A' }))

  await expect(requestsRespondCommand('1.1', [], { text: 'Sent.' })).rejects.toThrow(
    "More than one request has the number 1.1. Use an id instead:\n" +
      '  req-charter  1.1 Certificate of Incorporation\n' +
      "  req-buyer  1.3 Buyer charter · Buyer A's 1.1",
  )
  expect(calls.some((c) => c.method !== 'GET')).toBe(false)
})

test('a group responds by its own number, and a number only its group knows reaches that request', async () => {
  list.push(wireItem({ id: 'req-buyer', title: 'Buyer charter', category: 'corporate-docs', number: { group: 1, row: 3 }, groupNumber: { group: 4, row: 2 } }))

  await requestsRespondCommand('4.2', [], { text: 'Sent.' })

  expect(sent('PUT', '/req-buyer/status')).toEqual([{ responseText: 'Sent.', expected: { responseText: null } }])
})

test('add files a new item at the priority it is given, and Moderate is the word for medium', async () => {
  await requestsAddCommand('Board Minutes', { priority: 'critical' })
  await requestsAddCommand('Stock Ledger', { priority: 'Moderate' })

  expect(sent('POST', '/projects/room1/document-requests').map((body) => body.priority)).toEqual(['critical', 'medium'])
})

test('add with a priority Mage does not have names the ones it has, and writes nothing', async () => {
  await expect(requestsAddCommand('Board Minutes', { priority: 'urgent' })).rejects.toThrow(
    '"urgent" is not a priority. Choose critical, high, moderate or low.',
  )
  expect(calls).toEqual([])
})

test('edit sends only what is named, in the words Mage takes, and prints the request with --json', async () => {
  await requestsEditCommand('2.1', { priority: 'moderate', due: '2026-12-18', owner: 'jordan lee' })
  await requestsEditCommand('req-bylaws', {
    title: 'Amended Bylaws',
    description: 'Every amendment since formation',
    section: 'Equity & Securities',
    status: 'In Progress',
    text: 'To follow.',
    requestedOn: '2026-12-01',
    receivedOn: '2026-12-10',
    owner: 'SAM@example.com',
    json: true,
  })

  expect(sent('PUT', '/document-requests/req-plan')).toEqual([
    { priority: 'medium', dueDate: '2026-12-18', assignedToUserId: 'user-jordan' },
  ])
  expect(sent('PUT', '/document-requests/req-bylaws')).toEqual([
    {
      title: 'Amended Bylaws',
      description: 'Every amendment since formation',
      category: 'equity-securities',
      status: 'partial',
      responseText: 'To follow.',
      requestedDay: '2026-12-01',
      receivedDay: '2026-12-10',
      assignedToUserId: 'user-sam',
      expected: { responseText: null },
    },
  ])
  expect(strip(stderr.join(''))).toContain('Updated "2.1 Equity Incentive Plan".')
  const updated = JSON.parse(stdout.join('')) as { title: string; section: string; priority: string; status: string }
  expect([updated.title, updated.section, updated.priority, updated.status]).toEqual([
    'Amended Bylaws',
    'Equity & Securities',
    'High',
    'In progress',
  ])
})

test('an owner can be named by the id `mage people --json` gives', async () => {
  await requestsEditCommand('1.2', { owner: 'user-sam-2' })

  expect(sent('PUT', '/document-requests/req-bylaws')).toEqual([{ assignedToUserId: 'user-sam-2' }])
})

test('mage people lists the deal team, who can own a request, apart from the rest, and --json gives their ids', async () => {
  await peopleCommand({})
  const shown = printed()
  stdout = []
  await peopleCommand({ json: true })

  expect(shown).toEqual([
    'Deal team',
    '  Jordan Lee  jordan@example.com',
    '  Sam Park  sam@example.com',
    '  Sam Park  spark@example.com',
    'Data room only',
    '  Gale Founder  gale@example.com',
  ])
  expect(JSON.parse(stdout.join(''))).toEqual(PEOPLE)
})

test('edit clears a date or the owner with none, and the written response with an empty text', async () => {
  await requestsEditCommand('1.2', { due: 'none', receivedOn: 'none', owner: 'none', text: '' })

  expect(sent('PUT', '/document-requests/req-bylaws')).toEqual([
    { dueDate: null, receivedDay: null, assignedToUserId: '', responseText: '', expected: { responseText: null } },
  ])
  expect(calls.some((c) => c.url.endsWith('/collaborators'))).toBe(false)
})

test('an owner who is unknown, outside the team or one of two with the name is refused with the choices, and nothing is written', async () => {
  const team = '  Jordan Lee  jordan@example.com\n  Sam Park  sam@example.com\n  Sam Park  spark@example.com'
  const choices = (name: string) => `"${name}" can't own a request in this deal. Choose one of:\n${team}`

  await expect(requestsEditCommand('1.2', { owner: 'Jordan' })).rejects.toThrow(choices('Jordan'))
  await expect(requestsEditCommand('1.2', { owner: 'Gale Founder' })).rejects.toThrow(choices('Gale Founder'))
  await expect(requestsEditCommand('1.2', { owner: 'Sam Park' })).rejects.toThrow(
    'More than one person is named "Sam Park". Use an email instead:\n  Sam Park  sam@example.com\n  Sam Park  spark@example.com',
  )
  expect(calls.some((c) => c.method !== 'GET')).toBe(false)
})

test.each([
  [{}, 'Nothing to change. Pass --title,'],
  [{ title: ' ' }, 'A request needs a title.'],
  [{ section: '' }, 'Name the section to move the request to.'],
  [{ owner: '' }, 'Name the owner, or write none for no owner.'],
  [{ priority: 'urgent' }, '"urgent" is not a priority. Choose critical, high, moderate or low.'],
  [{ status: 'done' }, '"done" is not a status. Choose requested, outstanding, "in progress", "under review", received or "not applicable".'],
  [{ due: 'Friday' }, '"Friday" is not a date. Write it like 2026-12-18, or write none to clear it.'],
  [{ due: '2026-02-30' }, '"2026-02-30" is not a date.'],
  [{ requestedOn: 'none' }, '"none" is not a date. Write it like 2026-12-18.'],
])('edit with %p says what would be accepted, and sends nothing', async (edits, message) => {
  await expect(requestsEditCommand('1.2', edits)).rejects.toThrow(message)
  expect(calls).toEqual([])
})

const left = () => list.map((item) => item.id).sort()

test('rm asks first and says it is final, so without -f in a shell nobody types in nothing is deleted', async () => {
  await expect(requestsRmCommand(['1.2'], {})).rejects.toThrow(
    'Delete request "1.2 Bylaws"? You can\'t undo this.\nRefusing in a non-interactive shell. Run it again with -f to confirm.',
  )
  await expect(requestsRmCommand(['1.2', 'req-plan'], {})).rejects.toThrow(
    'Delete all of these requests?\n  "1.2 Bylaws"\n  "2.1 Equity Incentive Plan"\nYou can\'t undo this.',
  )
  expect(calls.every((c) => c.method === 'GET')).toBe(true)
})

test('rm -f deletes the requests named by number or id, each once, and leaves the rest', async () => {
  await requestsRmCommand(['1.2'], { force: true })
  expect(strip(stderr.join(''))).toBe('✓ Deleted "1.2 Bylaws".\n')
  expect(left()).toEqual(['req-charter', 'req-loans', 'req-plan'])

  await requestsRmCommand(['2.1', 'req-plan', 'req-loans'], { force: true, json: true })

  expect(JSON.parse(stdout.join(''))).toEqual([
    { deleted: 'req-plan', number: '2.1', title: 'Equity Incentive Plan' },
    { deleted: 'req-loans', number: '3.1', title: 'Every loan agreement' },
  ])
  expect(left()).toEqual(['req-charter'])
})

test('rm deletes nothing when one target is not on the list or its number is shared', async () => {
  list.push(wireItem({ id: 'req-buyer', title: 'Buyer charter', number: { group: 1, row: 3 }, groupNumber: { group: 1, row: 1 }, groupName: 'Buyer A' }))
  const before = left()

  await expect(requestsRmCommand(['1.2', '9.9'], { force: true })).rejects.toThrow('No request "9.9" on the Request List.')
  await expect(requestsRmCommand(['1.2', '1.1'], { force: true })).rejects.toThrow(
    "More than one request has the number 1.1. Use an id instead:\n" +
      '  req-charter  1.1 Certificate of Incorporation\n' +
      "  req-buyer  1.3 Buyer charter · Buyer A's 1.1",
  )
  expect(left()).toEqual(before)
})

test('rm goes on past a request it could not delete, says why, and exits with an error', async () => {
  const route = globalThis.fetch
  globalThis.fetch = (async (url: unknown, init?: RequestInit) =>
    init?.method === 'DELETE' && String(url).endsWith('/req-bylaws')
      ? Response.json({ detail: "This API key can't delete documents, folders or requests." }, { status: 403 })
      : route(url as string, init)) as typeof fetch

  await requestsRmCommand(['1.2', '2.1'], { force: true })

  expect(strip(stderr.join(''))).toBe(
    `✗ "1.2 Bylaws": This API key can't delete documents, folders or requests.\n✓ Deleted "2.1 Equity Incentive Plan".\n`,
  )
  expect(process.exitCode).toBe(1)
  expect(left()).toEqual(['req-bylaws', 'req-charter', 'req-loans'])
})
