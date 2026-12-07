import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uploadCommand } from '../commands/dataroom/upload'

const ENV_KEYS = ['MAGE_API_KEY', 'MAGE_ROOM_ID', 'MAGE_API_URL', 'XDG_CONFIG_HOME']
const savedEnv: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch
let dir: string
let stderr: string[]
let stdout: string[]
let stderrSpy: ReturnType<typeof spyOn>
let stdoutSpy: ReturnType<typeof spyOn>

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
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const path = String(url)
    if (path.endsWith('/uploads/multipart/initiate?project_id=room1') && init?.method === 'POST') {
      const { filename } = JSON.parse(String(init.body)) as { filename: string }
      return json({
        upload_id: filename,
        chunk_size: 1024,
        total_parts: 1,
        presigned_urls: { '1': `https://storage.example/${filename}` },
        transfer_mode: 'multipart',
      })
    }
    if (path.startsWith('https://storage.example/') && init?.method === 'PUT') {
      return new Response(null, { status: 200, headers: { etag: '"e1"' } })
    }
    const complete = path.match(/\/uploads\/multipart\/([^/]+)\/complete\?project_id=room1$/)
    if (complete && init?.method === 'POST') {
      const uploadId = complete[1]
      if (uploadId === undefined) throw new Error(`complete path carries no upload id: ${path}`)
      return json({ document_id: `doc-${uploadId}`, status: 'processing' })
    }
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

test('every file sent lands in the deal data room and is reported as uploaded', async () => {
  await uploadCommand([dir], {})

  expect(lines().some((line) => line.includes('Uploaded 2/2'))).toBe(true)
})

test('a login from before the move is told to sign in again, not sent to the old server', async () => {
  delete process.env.MAGE_API_KEY
  delete process.env.MAGE_ROOM_ID
  delete process.env.MAGE_API_URL
  const { saveConfig } = await import('../config')
  saveConfig({ apiKey: 'mk_live_old', apiKeyId: 'key_old', roomId: 'room_old', baseUrl: 'https://api-dataroom.example.com' })

  await expect(uploadCommand([dir], {})).rejects.toThrow('Run `mage login` to sign in again.')
})

test('an agent with only a key is told to name the deal, since a key no longer carries one', async () => {
  delete process.env.MAGE_ROOM_ID

  await expect(uploadCommand([dir], {})).rejects.toThrow('set MAGE_ROOM_ID')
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
