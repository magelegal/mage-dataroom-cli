import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Coverage, DocumentSummary } from '../client'
import { uploadCommand } from '../commands/dataroom/upload'

// ── The whole command against a stubbed API ────────────────────────────────

const ENV_KEYS = ['MAGE_API_KEY', 'MAGE_ROOM_ID', 'MAGE_API_URL', 'XDG_CONFIG_HOME']
const savedEnv: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch
let dir: string
let stderr: string[]
let stdout: string[]
let stderrSpy: ReturnType<typeof spyOn>
let stdoutSpy: ReturnType<typeof spyOn>

function landed(name: string): DocumentSummary {
  return {
    id: `doc-${name}`,
    name,
    status: 'processing',
    processingPhase: 'uploaded',
    folderPath: null,
    litePageCount: null,
    liteCategory: null,
    indexNumber: null,
    version: 1,
    externalSource: null,
    createdAt: '2026-01-01T00:00:00Z',
  }
}

const coverage: Coverage = {
  roomId: 'room1',
  computed: true,
  missingRequiredCount: 0,
  computedAt: '2026-01-01T00:00:00Z',
  items: [
    {
      itemId: 'item-1',
      label: 'Charter',
      requirementLevel: 'required',
      status: 'present',
      matchedDocumentIds: [],
      completed: true,
      section: 'Corporate',
      expectedScope: 'The charter.',
      founderHint: 'Check your records.',
      multiDoc: true,
    },
  ],
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mage-upload-test-'))
  writeFileSync(join(dir, 'old.pdf'), 'old')
  writeFileSync(join(dir, 'new.pdf'), 'new')
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  process.env.MAGE_API_KEY = 'mk_test'
  process.env.MAGE_ROOM_ID = 'room1'
  process.env.MAGE_API_URL = 'https://api.example.com'
  process.env.XDG_CONFIG_HOME = dir
  // The direct multipart road: each file's upload id is its name, so the
  // complete call knows which file it assembles.
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const path = String(url)
    if (path.endsWith('/uploads/initiate') && init?.method === 'POST') {
      const { filename } = JSON.parse(String(init.body)) as { filename: string }
      return json({
        uploadId: filename,
        s3Key: `rooms/room1/${filename}`,
        chunkSize: 1024,
        totalParts: 1,
        presignedUrls: { '1': `https://storage.example/${filename}` },
        expiresIn: 3600,
      })
    }
    if (path.startsWith('https://storage.example/') && init?.method === 'PUT') {
      return new Response(null, { status: 200, headers: { etag: '"e1"' } })
    }
    const complete = path.match(/\/uploads\/([^/]+)\/complete$/)
    if (complete && init?.method === 'POST') {
      const uploadId = complete[1]
      if (uploadId === undefined) throw new Error(`complete path carries no upload id: ${path}`)
      return json(landed(uploadId))
    }
    if (path.includes('/rooms/room1/coverage')) return json(coverage)
    throw new Error(`unexpected request ${init?.method} ${path}`)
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
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

function lines(): string[] {
  return stderr.join('').split('\n').filter((line) => line.trim() !== '')
}

test('every file sent is reported as uploaded, and attached to the checklist item', async () => {
  await uploadCommand([dir], { forItem: 'item-1' })

  const printed = lines()
  expect(printed.some((line) => line.includes('Uploaded 2/2'))).toBe(true)
  expect(printed.some((line) => line.includes('Attached 2 documents to "Charter"'))).toBe(true)
})

test('--json names each file it uploaded and the document it became', async () => {
  await uploadCommand([dir], { json: true })

  const payload = JSON.parse(stdout.join('')) as {
    uploaded: number
    results: { file: string; documentId: string }[]
  }
  expect(payload.uploaded).toBe(2)
  const byFile = Object.fromEntries(payload.results.map((r) => [r.file, r.documentId]))
  expect(byFile).toEqual({ [join(dir, 'old.pdf')]: 'doc-old.pdf', [join(dir, 'new.pdf')]: 'doc-new.pdf' })
})
