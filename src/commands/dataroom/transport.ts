import { type FileHandle, open, stat } from 'node:fs/promises'
import { ApiError, type DocUploadPart, type MageClient, unquotedEtag } from '../../client'
import { formatBytes, type UploadItem } from '../../walk'

export const MAX_FILE_SIZE = 100 * 1024 * 1024 * 1024

const PART_ATTEMPTS = 3

const RETRY_PAUSE_MS = 500

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
let pause: (ms: number) => Promise<void> = sleep

/** Tests only: record the pauses instead of sleeping them. No argument
    restores the real pause. */
export function setRetryPause(fn?: (ms: number) => Promise<void>): void {
  pause = fn ?? sleep
}

/** The error a part fails with when neither storage nor the API's relay gave
    any response: plain words, the network's own reason, and what to do. A
    re-run is safe, since files already in the room are left as they are. */
export function bothRoadsFailedMessage(reason?: string): string {
  return (
    `Could not upload this file. Storage and the Mage API did not answer` +
    `${reason ? ` (${reason})` : ''}. ` +
    `Check your internet, VPN, or proxy, then run the same upload again.`
  )
}

interface PartFailure {
  rank: number
  message: string
}
const STORAGE_SILENT = 0
const STORAGE_ANSWER = 1
const RELAY_ANSWER = 2
const BOTH_SILENT = 3

let relayPinned = false

/** Does this run send its parts through the API? */
export function isRelayPinned(): boolean {
  return relayPinned
}

/** Tests only: a fresh run starts on the direct road. */
export function resetRelayPin(): void {
  relayPinned = false
}

async function relayOnce(
  client: MageClient,
  roomId: string,
  uploadId: string,
  partNumber: number,
  body: Uint8Array,
): Promise<{ etag: string } | { retry: PartFailure }> {
  try {
    return { etag: await client.relayDocumentUploadPart(roomId, uploadId, partNumber, body) }
  } catch (err) {
    if (!(err instanceof ApiError)) throw err
    if (err.status === 0) {
      relayPinned = false
      return { retry: { rank: BOTH_SILENT, message: bothRoadsFailedMessage(err.networkReason) } }
    }
    if (err.status >= 500) return { retry: { rank: RELAY_ANSWER, message: err.detail } }
    throw err
  }
}

async function putPart(
  client: MageClient,
  roomId: string,
  uploadId: string,
  partNumber: number,
  url: string | undefined,
  body: Uint8Array,
): Promise<string> {
  let partUrl = url
  let failure: PartFailure = { rank: STORAGE_SILENT, message: 'part upload failed' }
  const fail = (next: PartFailure) => {
    if (next.rank >= failure.rank) failure = next
  }
  let waitFirst = false
  let retries = 0
  for (let attempt = 1; attempt <= PART_ATTEMPTS; attempt++) {
    if (waitFirst) {
      retries += 1
      await pause(RETRY_PAUSE_MS * 2 ** (retries - 1))
    }
    waitFirst = true
    if (relayPinned) {
      const relayed = await relayOnce(client, roomId, uploadId, partNumber, body)
      if ('etag' in relayed) return relayed.etag
      fail(relayed.retry)
      continue
    }
    if (!partUrl) {
      partUrl = (await client.signDocumentUploadPart(roomId, uploadId, partNumber)).presignedUrl
    }
    let res: Response
    try {
      res = await fetch(partUrl, { method: 'PUT', body })
    } catch (err) {
      relayPinned = true
      fail({ rank: STORAGE_SILENT, message: (err as Error).message })
      waitFirst = false
      continue
    }
    if (res.ok) {
      const etag = unquotedEtag(res)
      if (etag) return etag
      fail({ rank: STORAGE_ANSWER, message: 'storage returned no ETag for the uploaded part' })
    } else {
      fail({ rank: STORAGE_ANSWER, message: `storage rejected part ${partNumber} (HTTP ${res.status})` })
      if (res.status === 403) {
        partUrl = undefined
        waitFirst = false
      }
    }
  }
  throw new Error(failure.message)
}

async function readFully(handle: FileHandle, length: number, position: number, filename: string): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) throw new Error(`${filename} changed size while uploading`)
    filled += bytesRead
  }
  return buffer
}

/** Upload one file via direct-to-S3 multipart: initiate → PUT parts → complete. */
export async function uploadFileDirect(
  client: MageClient,
  roomId: string,
  item: UploadItem,
): Promise<{ id: string }> {
  const { size } = await stat(item.absPath)
  const plan = await client.initiateDocumentUpload(roomId, {
    filename: item.filename,
    fileSize: size,
    folderPath: item.folderPath,
  })

  const parts: DocUploadPart[] = []
  const handle = await open(item.absPath, 'r')
  try {
    for (let partNumber = 1; partNumber <= plan.totalParts; partNumber++) {
      const position = (partNumber - 1) * plan.chunkSize
      const length = Math.min(plan.chunkSize, size - position)
      const buffer = await readFully(handle, length, position, item.filename)
      const etag = await putPart(
        client,
        roomId,
        plan.uploadId,
        partNumber,
        plan.presignedUrls[String(partNumber)],
        buffer,
      )
      parts.push({ partNumber, etag })
    }
  } finally {
    await handle.close()
  }

  return client.completeDocumentUpload(roomId, plan.uploadId, parts)
}

/** Upload one file, refusing an empty or over-ceiling file before any request. */
export async function uploadFile(
  client: MageClient,
  roomId: string,
  item: UploadItem,
): Promise<{ id: string }> {
  const { size } = await stat(item.absPath)
  if (size === 0) throw new Error(`${item.filename} is empty.`)
  if (size > MAX_FILE_SIZE) {
    throw new Error(
      `${item.filename} is ${formatBytes(size)}. That is over the ${formatBytes(MAX_FILE_SIZE)} per-file limit.`,
    )
  }
  return uploadFileDirect(client, roomId, item)
}

const CONCURRENCY = 5

/** What became of one file in a batch upload. */
export interface UploadResult {
  item: UploadItem
  ok: boolean
  documentId?: string
  error?: string
}

/** Upload files five at a time, reporting each one as it settles. */
export async function uploadAll(
  client: MageClient,
  roomId: string,
  items: UploadItem[],
  onSettled: (result: UploadResult) => void = () => {},
): Promise<UploadResult[]> {
  const results: UploadResult[] = []
  for (let i = 0; i < items.length; i += CONCURRENCY) {
    const batch = items.slice(i, i + CONCURRENCY)
    const settled = await Promise.allSettled(batch.map((item) => uploadFile(client, roomId, item)))
    settled.forEach((s, idx) => {
      const item = batch[idx]!
      const result: UploadResult =
        s.status === 'fulfilled'
          ? { item, ok: true, documentId: s.value.id }
          : { item, ok: false, error: s.reason instanceof Error ? s.reason.message : String(s.reason) }
      results.push(result)
      onSettled(result)
    })
  }
  return results
}
