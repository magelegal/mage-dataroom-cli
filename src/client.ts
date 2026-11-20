/**
 * Thin HTTP client over the Mage lite data-room API.
 *
 * All real logic lives server-side; this is a typed wrapper over the endpoints
 * the CLI reaches. Authentication is one of two headers:
 *
 *  - `X-API-Key` — the long-lived room-scoped key every data command uses.
 *  - `Authorization: Bearer <jwt>` — a short-lived WorkOS access token, used
 *    only by the control-plane commands (`login` / `rooms` / `use`) to act as
 *    the signed-in user: list the org's rooms and mint/revoke the CLI's key.
 */

/** A document row as the room's list/upload endpoints return it (camelCase wire). */
export interface DocumentSummary {
  id: string
  name: string
  /** The file name the server serves this document under: a renamed
   *  document keeps its upload's extension and has no path separators.
   *  Absent from servers that predate the field. */
  fileName?: string
  status: string
  processingPhase: string | null
  folderPath: string | null
  litePageCount: number | null
  liteCategory: string | null
  indexNumber: string | null
  version: number
  externalSource: string | null
  createdAt: string
  /** Set only on an upload's answer: `existing` when the room already held
   *  this file (same folder, same name, same bytes) and no new row was made. */
  placement?: 'created' | 'existing' | null
}

/** What a key resolves to — returned by the room-less `/cli/context` probe. */
export interface RoomContext {
  roomId: string
  roomName: string
  keyName: string
}

export interface FolderSet {
  folders: string[]
}

/** One readiness checklist item, as the coverage endpoint returns it. */
export interface CoverageItem {
  itemId: string
  label: string
  requirementLevel: string
  /** present | partial | missing | not_applicable */
  status: string
  /** The documents currently attached to the item. */
  matchedDocumentIds: string[]
  completed: boolean
  section: string
  expectedScope: string
  founderHint: string
  multiDoc: boolean
}

/** The room's readiness checklist (gap analysis) with per-item statuses. */
export interface Coverage {
  roomId: string
  /** False until the first analysis has run (right after documents arrive). */
  computed: boolean
  missingRequiredCount: number
  computedAt: string | null
  items: CoverageItem[]
}

/** A data room as the org-scoped rooms list returns it. */
export interface LiteRoom {
  id: string
  name: string
  companyName: string | null
  fundingStage: string | null
  documentCount: number
  status: string
  createdAt: string
  teamNdaRequired: boolean
  teamNdaAccepted: boolean
}

/** The signed-in user, from `/me` (which also provisions their org on first call). */
export interface LiteMe {
  userId: string
  email: string | null
  orgId: string | null
}

/** The mint response — the ONLY time the raw `key` is ever returned. */
export interface DocumentUrl {
  url: string
  isPdfDerivative: boolean
}

export interface MintedApiKey {
  id: string
  name: string
  keyPrefix: string
  key: string
  createdAt: string
}

/** Presigned plan for one document's direct-to-S3 multipart upload. The client
    slices the file into `totalParts` chunks of `chunkSize` bytes and PUTs each
    to its URL in `presignedUrls` (keyed by 1-based part number — JSON object
    keys, so strings on the wire). */
export interface DocUploadPlan {
  uploadId: string
  s3Key: string
  chunkSize: number
  totalParts: number
  presignedUrls: Record<string, string>
  expiresIn: number
}

/** One uploaded part's identity, echoed back to assemble the object. */
export interface DocUploadPart {
  partNumber: number
  etag: string
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    /** For a request that got no response (status 0): the short network
        reason alone, e.g. `ECONNREFUSED`, for callers that word their own
        sentence around it. */
    readonly reason?: string,
  ) {
    super(detail)
    this.name = 'ApiError'
  }
}

// Error codes that mean the connection was never established — DNS, refused,
// unreachable, or a connect-phase timeout. Only these justify "could not
// reach"; anything after the connect (a reset, a broken pipe, a TLS failure
// mid-stream) means the service answered the dial and something interrupted
// the request in flight — usually a proxy, VPN, or unstable network, not an
// outage. Reporting those as "could not reach" sends the user to a status
// page when the actionable fix is their network path or a retry.
const NEVER_CONNECTED_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
])

/** Deepest cause with a message — undici wraps the real failure in layers of
    generic "fetch failed" TypeErrors. */
function rootCause(err: Error): { code?: string; message: string } {
  let code: string | undefined
  let message = err.message
  let cursor: unknown = err
  while (cursor instanceof Error) {
    const c = (cursor as Error & { code?: string }).code
    if (typeof c === 'string' && c.length > 0) code = c
    if (cursor.message) message = cursor.message
    cursor = cursor.cause
  }
  return { code, message }
}

/** One terse line for the parenthetical — TLS and socket errors carry
    multi-line library internals no user should have to read. */
function describeCause(code: string | undefined, message: string): string {
  const firstLine = (message.split('\n')[0] ?? '').trim()
  if (code && (firstLine.length > 80 || firstLine.length === 0)) return code
  if (code && !firstLine.includes(code)) return `${code}: ${firstLine}`
  return firstLine || 'unknown error'
}

/** Translate a thrown `fetch` into an ApiError whose message tells the truth
    about WHERE the request died. */
export function toFetchApiError(baseUrl: string, err: Error): ApiError {
  const { code, message } = rootCause(err)
  const cause = describeCause(code, message)
  if (code && NEVER_CONNECTED_CODES.has(code)) {
    return new ApiError(0, `Could not reach ${baseUrl} (${cause})`, cause)
  }
  return new ApiError(
    0,
    `The connection to ${baseUrl} was interrupted before a response arrived (${cause}). ` +
      `The service is likely up. A proxy, VPN, or unstable network can break ` +
      `requests mid-flight. Try again.`,
    cause,
  )
}

const API_PREFIX = '/api/v1/lite'

// Baked in at build time (tsup `define`); absent when the source runs directly.
declare const __VERSION__: string

/** `@magelegal/cli/<version>`: every call to the API names the CLI build that
    made it. Read per call, so a run from source reads as a dev build. */
function userAgent(): string {
  return `@magelegal/cli/${typeof __VERSION__ === 'undefined' ? '0.0.0-dev' : __VERSION__}`
}

/** How this client authenticates: a room key (data plane) or a user JWT (control plane). */
export type ClientAuth = { kind: 'apiKey'; key: string } | { kind: 'bearer'; token: string }

interface RequestInit_ {
  body?: string
  json?: unknown
  expectEmpty?: boolean
}

export class MageClient {
  private readonly auth: ClientAuth

  constructor(
    private readonly baseUrl: string,
    auth: ClientAuth | string,
  ) {
    // A bare string is an API key — keeps the common call sites terse.
    this.auth = typeof auth === 'string' ? { kind: 'apiKey', key: auth } : auth
  }

  /** The headers every call to the API carries: this client's credential and
      the CLI build that made the call. */
  private baseHeaders(): Record<string, string> {
    return {
      ...(this.auth.kind === 'apiKey'
        ? { 'X-API-Key': this.auth.key }
        : { Authorization: `Bearer ${this.auth.token}` }),
      'User-Agent': userAgent(),
    }
  }

  private async request<T>(method: string, path: string, init: RequestInit_ = {}): Promise<T> {
    const headers: Record<string, string> = { ...this.baseHeaders(), Accept: 'application/json' }
    let body = init.body
    if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(init.json)
    }

    let res: Response
    try {
      res = await fetch(`${this.baseUrl}${API_PREFIX}${path}`, { method, headers, body })
    } catch (err) {
      throw toFetchApiError(this.baseUrl, err as Error)
    }

    if (!res.ok) throw await toApiError(res)
    if (init.expectEmpty || res.status === 204) return undefined as T
    return (await res.json()) as T
  }

  /** Resolve the calling key to its room — backs `mage login`. */
  getContext(): Promise<RoomContext> {
    return this.request<RoomContext>('GET', '/cli/context')
  }

  listDocuments(roomId: string): Promise<DocumentSummary[]> {
    return this.request<DocumentSummary[]>('GET', `/rooms/${roomId}/documents`)
  }

  /** Mint a short-lived presigned URL for a document's file bytes.

      Requires a key minted with the `room:download` permission — keys created
      before permissions existed (or minted without Download) get a 403 with
      `missing_permission` in the detail. Every mint lands on the room's
      access-audit trail server-side. */
  getDocumentUrl(roomId: string, documentId: string): Promise<DocumentUrl> {
    return this.request<DocumentUrl>(
      'GET',
      `/rooms/${roomId}/documents/${documentId}/url?download=true&intent=open`,
    )
  }

  // ── Direct-to-S3 multipart upload (the bytes never transit the API) ──────

  /** Begin a direct-to-S3 multipart upload of one document into a room's
      folder (`folderPath`; null or omitted is the room's top level). Returns
      the full presigned plan. */
  initiateDocumentUpload(
    roomId: string,
    file: { filename: string; fileSize: number; contentType?: string; folderPath?: string | null },
  ): Promise<DocUploadPlan> {
    return this.request<DocUploadPlan>('POST', '/uploads/initiate', {
      json: {
        target: { kind: 'room_document', roomId, folderPath: file.folderPath ?? null },
        filename: file.filename,
        fileSize: file.fileSize,
        contentType: file.contentType || 'application/octet-stream',
      },
    })
  }

  /** Re-presign one part whose URL expired (or was missing) mid-upload. */
  signDocumentUploadPart(
    uploadId: string,
    partNumber: number,
  ): Promise<{ presignedUrl: string; expiresIn: number }> {
    return this.request<{ presignedUrl: string; expiresIn: number }>(
      'POST',
      `/uploads/${uploadId}/sign-part`,
      { json: { partNumber } },
    )
  }

  /** Send one part through the API instead of straight to storage: the
      second road for a part whose storage PUT got no response. The API writes
      it to the same upload and answers with the part's ETag, returned here
      unquoted, as the direct path returns it. */
  async relayDocumentUploadPart(
    uploadId: string,
    partNumber: number,
    body: Uint8Array,
  ): Promise<string> {
    let res: Response
    try {
      res = await fetch(
        `${this.baseUrl}${API_PREFIX}/uploads/${uploadId}/part/${partNumber}`,
        {
          method: 'PUT',
          headers: { ...this.baseHeaders(), 'Content-Type': 'application/octet-stream' },
          body,
        },
      )
    } catch (err) {
      throw toFetchApiError(this.baseUrl, err as Error)
    }
    if (!res.ok) throw await toApiError(res)
    const etag = res.headers.get('etag')?.replace(/"/g, '')
    if (!etag) throw new ApiError(res.status, 'The API returned no ETag for the relayed part')
    return etag
  }

  /** Assemble the uploaded parts and create the room document, in the
      folder named at initiate. The server hashes the stored file itself, so
      content dedup needs nothing from the client. */
  completeDocumentUpload(uploadId: string, parts: DocUploadPart[]): Promise<DocumentSummary> {
    return this.request<DocumentSummary>('POST', `/uploads/${uploadId}/complete`, {
      json: { parts },
    })
  }

  createFolder(roomId: string, folderPath: string): Promise<FolderSet> {
    return this.request<FolderSet>('POST', `/rooms/${roomId}/folders`, { json: { folderPath } })
  }

  deleteFolder(roomId: string, folderPath: string): Promise<FolderSet> {
    return this.request<FolderSet>('POST', `/rooms/${roomId}/folders/delete`, { json: { folderPath } })
  }

  deleteDocument(roomId: string, documentId: string): Promise<void> {
    return this.request<void>('DELETE', `/rooms/${roomId}/documents/${documentId}`, {
      expectEmpty: true,
    })
  }

  /** The room's readiness checklist — what's present, partial, and missing. */
  getCoverage(roomId: string): Promise<Coverage> {
    return this.request<Coverage>('GET', `/rooms/${roomId}/coverage`)
  }

  /**
   * Set the FULL set of documents attached to one checklist item (the server
   * diffs it against its own matches, so pass the merged set — existing
   * attachments plus additions). Returns the refreshed coverage.
   */
  setCoverageItem(roomId: string, itemId: string, documentIds: string[]): Promise<Coverage> {
    return this.request<Coverage>('PUT', `/rooms/${roomId}/coverage/items/${itemId}`, {
      json: { documentIds },
    })
  }

  // ── Control plane (bearer auth): the signed-in user, not a room key ──────

  /** The signed-in user; the first call also provisions their lite org. */
  getMe(): Promise<LiteMe> {
    return this.request<LiteMe>('GET', '/me')
  }

  /** Every room in the user's org — how OAuth login discovers what to bind to. */
  listRooms(): Promise<LiteRoom[]> {
    return this.request<LiteRoom[]>('GET', '/rooms')
  }

  /** Create a room in the user's org — the zero-room first-login path. */
  createRoom(name: string): Promise<LiteRoom> {
    return this.request<LiteRoom>('POST', '/rooms', { json: { name } })
  }

  /** Mint a room-scoped key (owner/admin only). The raw key is returned exactly once. */
  mintApiKey(roomId: string, name: string): Promise<MintedApiKey> {
    // Permissions are explicit (not the server default) so the CLI's contract
    // is visible here: read + download + organize, never room management.
    return this.request<MintedApiKey>('POST', `/rooms/${roomId}/api-keys`, {
      json: { name, permissions: ['room:view', 'room:download', 'room:edit'] },
    })
  }

  /** Revoke a key — how a re-login retires the key it replaces. */
  revokeApiKey(roomId: string, keyId: string): Promise<void> {
    return this.request<void>('POST', `/rooms/${roomId}/api-keys/${keyId}/revoke`, {
      expectEmpty: true,
    })
  }
}

/**
 * The deployment's public WorkOS client id — the OAuth bootstrap. Standalone
 * and UNauthenticated: it runs before any credential exists.
 */
export async function fetchAuthConfig(baseUrl: string): Promise<{ clientId: string }> {
  let res: Response
  try {
    res = await fetch(`${baseUrl}${API_PREFIX}/cli/auth-config`, {
      headers: { Accept: 'application/json', 'User-Agent': userAgent() },
    })
  } catch (err) {
    throw toFetchApiError(baseUrl, err as Error)
  }
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as { clientId: string }
}

async function toApiError(res: Response): Promise<ApiError> {
  let detail = res.statusText || `HTTP ${res.status}`
  try {
    const data = (await res.json()) as { detail?: unknown }
    if (typeof data?.detail === 'string') detail = data.detail
    else if (data?.detail != null) detail = JSON.stringify(data.detail)
  } catch {
    // Non-JSON error body — keep the status text.
  }
  return new ApiError(res.status, detail)
}
