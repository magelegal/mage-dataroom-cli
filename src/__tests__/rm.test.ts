import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DocumentSummary, FORCE_HINT, TOO_LATE_TO_UNDO } from '../client'
import { downloadCommand } from '../commands/dataroom/download'
import { resolveDocument, rmCommand, undoCommand } from '../commands/dataroom/rm'
import { program } from '../program'

function doc(partial: Partial<DocumentSummary> & { id: string; name: string }): DocumentSummary {
  return {
    status: 'ready',
    processingPhase: null,
    folderPath: null,
    indexNumber: null,
    version: 1,
    externalSource: null,
    createdAt: '2026-01-01T00:00:00Z',
    ...partial,
  }
}

const docs: DocumentSummary[] = [
  doc({ id: 'a1', name: 'charter.pdf', folderPath: 'Legal' }),
  doc({ id: 'a2', name: 'charter.pdf', folderPath: 'Corp' }),
  doc({ id: 'a3', name: 'unique.pdf', folderPath: null }),
]

test('resolves by exact id first', () => {
  expect(resolveDocument(docs, 'a2').id).toBe('a2')
})

test('resolves a unique name without a folder', () => {
  expect(resolveDocument(docs, 'unique.pdf').id).toBe('a3')
})

test('disambiguates a duplicate name by folder/name', () => {
  expect(resolveDocument(docs, 'Corp/charter.pdf').id).toBe('a2')
})

test('throws on an ambiguous bare name', () => {
  expect(() => resolveDocument(docs, 'charter.pdf')).toThrow(/matches 2 documents/)
})

test('throws when nothing matches', () => {
  expect(() => resolveDocument(docs, 'nope.pdf')).toThrow(/No document matches/)
})

const API = 'https://api.example.com/api/v1'
const RUN = { deletionId: 'del-1', requestedCount: 1, undoCapSeconds: 600, undoWindowSeconds: 20 }
const ENV = { MAGE_API_KEY: 'mk_test', MAGE_ROOM_ID: 'room-1', MAGE_API_URL: 'https://api.example.com' }
const envBackup = { ...process.env }
const realFetch = globalThis.fetch

let dir: string
let calls: string[]
let undoClosed: boolean
let stderr: string[]
let stdout: string[]
let spies: { mockRestore: () => void }[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mage-rm-test-'))
  Object.assign(process.env, ENV, { XDG_CONFIG_HOME: dir })
  calls = []
  undoClosed = false
  stderr = []
  stdout = []
  globalThis.fetch = (async (url: unknown, init?: { method?: string }) => {
    const call = `${init?.method ?? 'GET'} ${String(url).replace(API, '')}`
    calls.push(call)
    if (call.startsWith('GET /projects/room-1/documents?')) {
      return Response.json({
        documents: [
          { id: 'doc-1', name: 'Charter.pdf', status: 'ready', folder_path: 'Legal', created_at: '2026-01-01T00:00:00Z' },
          { id: 'doc-2', name: 'Minutes', status: 'ready', folder_path: null, created_at: '2026-01-01T00:00:00Z' },
          { id: 'doc-3', name: 'Gone.pdf', status: 'ready', folder_path: null, created_at: '2026-01-01T00:00:00Z' },
        ],
        has_more: false,
      })
    }
    if (call === 'GET /projects/room-1/folders') return Response.json({ documentCounts: { Legal: 12, 'Legal/2025': 4, Minutes: 3, Spare: 0 } })
    if (call === 'GET /documents/doc-1/download-url?intent=download') {
      return Response.json({ url: 'https://storage.example/doc-1', filename: 'Charter.pdf' })
    }
    if (call === 'DELETE /documents/doc-3') return Response.json({ detail: 'Document not found' }, { status: 404 })
    if (/^DELETE \/documents\/doc-[12]$/.test(call)) return Response.json({ deletion: RUN, keptDocumentIds: [] })
    if (call === 'DELETE /projects/room-1/folders?path=Legal') {
      return Response.json({ detail: `Folder 'Legal' contains 12 document(s). ${FORCE_HINT}` }, { status: 400 })
    }
    const whole = call.match(/^DELETE \/projects\/room-1\/folders\?path=(\w+)&force=true$/)
    if (whole) {
      const requestedCount = whole[1] === 'Legal' ? 12 : 0
      return Response.json({ success: true, path: whole[1], message: 'Deleting', deletion: { ...RUN, requestedCount } })
    }
    if (call === 'DELETE /projects/room-1/folders?path=Spare') {
      return Response.json({ success: true, path: 'Spare', message: "Deleted folder 'Spare'", deletion: null })
    }
    if (call === 'POST /projects/room-1/deletions/del-1/undo') {
      if (undoClosed) return Response.json({ detail: 'undo_window_closed' }, { status: 409 })
      return Response.json({ deletionId: 'del-1', status: 'undone', documentCount: 0, folderCount: 1, totalDocumentCount: 2 })
    }
    throw new Error(`unexpected request ${call}`)
  }) as typeof fetch
  spies = [
    spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => Boolean(stderr.push(String(chunk)))),
    spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => Boolean(stdout.push(String(chunk)))),
  ]
})

afterEach(() => {
  for (const spy of spies) spy.mockRestore()
  globalThis.fetch = realFetch
  process.env = { ...envBackup }
  rmSync(dir, { recursive: true, force: true })
})

const said = () => stderr.join('').replace(/\u001b\[[0-9;]*m/g, '')
const writes = () => calls.filter((call) => !call.startsWith('GET'))

test('deleting a document says how to undo it and for how long, and --json carries the same', async () => {
  await rmCommand(['Legal/Charter.pdf'], { force: true })
  await rmCommand(['doc-1'], { force: true, json: true })

  expect(writes()).toEqual(['DELETE /documents/doc-1', 'DELETE /documents/doc-1'])
  expect(said()).toContain('Deleted "Charter.pdf".\nTo undo this in the next 10 minutes, run: mage undo del-1')
  expect(JSON.parse(stdout.join(''))).toEqual({
    deleted: 'doc-1',
    name: 'Charter.pdf',
    deletionId: 'del-1',
    documentCount: 1,
    undoForSeconds: 600,
  })
})

test('-rf deletes a folder and everything in it without asking, an empty one too, and says how to undo it', async () => {
  await rmCommand(['/Legal/'], { recursive: true, force: true })
  await rmCommand(['Spare'], { recursive: true, force: true })

  expect(writes()).toEqual([
    'DELETE /projects/room-1/folders?path=Legal&force=true',
    'DELETE /projects/room-1/folders?path=Spare&force=true',
  ])
  expect(said()).toContain('Deleted folder "Legal" and 12 documents.\nTo undo this in the next 10 minutes, run: mage undo del-1')
  expect(said()).toContain('Deleted folder "Spare".\nTo undo this')
})

test('without -f, -r asks with the number of documents first, and nothing goes until it is confirmed', async () => {
  await expect(rmCommand(['Legal'], { recursive: true })).rejects.toThrow(
    'Delete folder "Legal", its subfolders and the 12 documents in them?',
  )
  expect(writes()).toEqual([])
})

test.each([
  [['Legal'], { force: true }, '"Legal" is a folder. Add -r to delete it and the 12 documents in it.'],
  [['Spare'], {}, '"Spare" is a folder. Add -r to delete it.'],
  [[''], { recursive: true, force: true }, 'would mean the whole room'],
  [['/'], { recursive: true, force: true }, 'would mean the whole room'],
  [['.'], { recursive: true, force: true }, 'would mean the whole room'],
  [['./'], { folder: true, yes: true }, 'would mean the whole room'],
  [['doc-1', ' '], { force: true }, 'would mean the whole room'],
  [['Tax'], { recursive: true, force: true }, 'No document or folder matches "Tax".'],
  [['Nope.pdf'], { force: true }, 'No document matches "Nope.pdf".'],
  [['doc-1', 'Legal', 'Typo'], { recursive: true, force: true }, 'No document or folder matches "Typo".'],
])('rm %p with %p is refused and deletes nothing', async (targets, opts, message) => {
  await expect(rmCommand(targets, opts)).rejects.toThrow(message)
  expect(writes()).toEqual([])
})

test('a name both a document and a folder have is the document to rm, and -r asks which until the name is exact', async () => {
  await rmCommand(['Minutes'], { force: true })
  await expect(rmCommand(['Minutes'], { recursive: true, force: true })).rejects.toThrow(
    '"Minutes" is both a folder and a document. For the folder, write "Minutes/". For the document, use its id:\n  doc-2  Minutes',
  )
  await rmCommand(['Minutes/'], { recursive: true, force: true })
  await rmCommand(['doc-2'], { recursive: true, force: true })

  expect(writes()).toEqual([
    'DELETE /documents/doc-2',
    'DELETE /projects/room-1/folders?path=Minutes&force=true',
    'DELETE /documents/doc-2',
  ])
})

test('several targets go one by one after one question, each with its outcome, and what a named folder holds goes with it', async () => {
  await expect(rmCommand(['doc-2', 'Spare'], { recursive: true })).rejects.toThrow(
    'Delete all of these?\n  "Minutes"\n  folder "Spare" and the 0 documents in it',
  )
  await rmCommand(['doc-2', 'doc-3', 'doc-2', 'Legal', 'Legal/Charter.pdf', 'Legal/2025'], {
    recursive: true,
    force: true,
    json: true,
  })

  expect(writes()).toEqual([
    'DELETE /documents/doc-2',
    'DELETE /documents/doc-3',
    'DELETE /projects/room-1/folders?path=Legal&force=true',
  ])
  expect(JSON.parse(stdout.join(''))).toEqual([
    { target: 'doc-2', deleted: 'doc-2', name: 'Minutes', deletionId: 'del-1', documentCount: 1, undoForSeconds: 600 },
    { target: 'doc-3', error: 'Document not found' },
    { target: 'Legal', success: true, path: 'Legal', message: 'Deleting', deletionId: 'del-1', documentCount: 12, undoForSeconds: 600 },
  ])
  expect(process.exitCode).toBe(1)
  process.exitCode = 0
})

test('the flags rm had before keep deleting only what they did: --folder and -r --yes take an empty folder and no other', async () => {
  await rmCommand(['Spare'], { folder: true, yes: true })
  await rmCommand(['Spare'], { recursive: true, yes: true })
  await rmCommand(['Charter.pdf'], { yes: true })

  for (const old of [{ folder: true, yes: true }, { recursive: true, yes: true }]) {
    await expect(rmCommand(['Legal'], old)).rejects.toThrow(
      'Folder \'Legal\' contains 12 document(s). To delete them too, run: mage rm -r "Legal"',
    )
  }
  await expect(rmCommand(['Spare'], { folder: true })).rejects.toThrow('Mage deletes it only if it holds no documents.')
  expect(writes()).toEqual([
    'DELETE /projects/room-1/folders?path=Spare',
    'DELETE /projects/room-1/folders?path=Spare',
    'DELETE /documents/doc-1',
    'DELETE /projects/room-1/folders?path=Legal',
    'DELETE /projects/room-1/folders?path=Legal',
  ])
  expect(said()).not.toContain('folder "Spare".\nTo undo')
})

test('`mage rm -rf <folder>` parses as written, and --folder and --yes still parse but are not in the help', () => {
  const rm = program.commands.find((command) => command.name() === 'rm')!
  rm.parseOptions(['-rf', 'Corporate/Old drafts'])
  expect([rm.getOptionValue('recursive'), rm.getOptionValue('force')]).toEqual([true, true])
  expect(rm.parseOptions(['--folder', '-y', 'Spare']).operands).toEqual(['Spare'])
  expect([rm.getOptionValue('folder'), rm.getOptionValue('yes')]).toEqual([true, true])
  expect(rm.helpInformation()).not.toMatch(/--folder|--yes/)
})

test('mage undo puts a delete back, and says so when it is too late', async () => {
  await undoCommand('del-1', {})
  undoClosed = true

  expect(said()).toContain('Put back 1 folder and 2 documents.')
  await expect(undoCommand('del-1', {})).rejects.toThrow(TOO_LATE_TO_UNDO)
})

test('mage download --link prints one document\'s link and saves nothing', async () => {
  await downloadCommand('Legal/Charter.pdf', undefined, { link: true })

  expect(stdout.join('')).toBe('https://storage.example/doc-1\n')
  await expect(downloadCommand(undefined, undefined, { link: true })).rejects.toThrow('Name one document to get its link.')
  await expect(downloadCommand('doc-1', './here', { link: true })).rejects.toThrow('Leave out the destination.')
})
