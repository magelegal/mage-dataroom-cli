import { cliVersion } from './version'
import type { TokenGrant } from './workos'

/** A document in the room, as the CLI shows it. */
export interface DocumentSummary {
  id: string
  name: string
  fileName?: string
  status: string
  processingPhase: string | null
  folderPath: string | null
  indexNumber: string | null
  version: number
  externalSource: string | null
  createdAt: string
}

/** What a key acts as: returned by the `/cli/context` probe. */
export interface KeyContext {
  keyName: string
  email: string | null
  access: string[]
  organizationId?: string | null
  organizationName?: string | null
}

/** The result of making or removing a folder. */
export interface FolderResult {
  success: boolean
  path: string
  message: string
}

/** A deal, whose data room the CLI uploads into. */
export interface Room {
  id: string
  name: string
  documentCount: number
}

export interface DocumentUrl {
  url: string
  filename: string
}

/** The create response: the ONLY time the raw `key` is ever returned. */
export interface MintedApiKey {
  id: string
  name: string
  keyPrefix: string
  key: string
  createdAt: string
}

/** Presigned plan for one document's direct-to-S3 multipart upload. The client
    slices the file into `totalParts` chunks of `chunkSize` bytes and PUTs each
    to its URL in `presignedUrls` (keyed by 1-based part number). */
export interface DocUploadPlan {
  uploadId: string
  chunkSize: number
  totalParts: number
  presignedUrls: Record<string, string>
}

/** One uploaded part's identity, echoed back to assemble the object. */
export interface DocUploadPart {
  partNumber: number
  etag: string
}

/** How an item on the Request List stands, in the words the product uses. */
export type RequestStatusLabel = 'Requested' | 'In progress' | 'Received' | 'Not applicable'

/** One item on the deal's Request List, as the CLI shows it. */
export interface RequestItem {
  id: string
  number: string | null
  title: string
  section: string
  category: string | null
  status: RequestStatusLabel
  response: string | null
  resolution: 'will_not_produce' | 'to_be_provided_at_closing' | null
  documentIds: string[]
}

/** A new Request List item: its title, and optionally its section and what it asks for. */
export interface NewRequestItem {
  title: string
  description?: string
  category?: string | null
}

interface WireRequest {
  id: string
  title?: string | null
  description: string
  category?: string | null
  number?: { group: number; row: number } | null
  status: string
  responseText?: string | null
  resolution?: string | null
  fulfilledByDocumentIds?: string[] | null
}

interface WireDocument {
  id: string
  name: string
  file_name?: string | null
  status: string
  processing_phase?: string | null
  folder_path?: string | null
  vault_index_number?: string | null
  version?: number | null
  external_source?: string | null
  created_at: string
}

interface WireProject {
  id: string
  name: string
  documentCount?: number | null
}

interface WireUploadPlan {
  upload_id: string
  chunk_size: number
  total_parts: number
  presigned_urls: Record<string, string>
  transfer_mode?: string
}

export const ARCHIVE_TOO_LARGE =
  'This ZIP file is too large to upload from the CLI. Unzip it and upload the folder, or upload it in Mage.'

const DOCUMENT_PAGE = 500
const PROJECT_PAGE = 100
const REQUEST_PAGE = 500

const STATUS_LABELS: Record<string, RequestStatusLabel> = {
  requested: 'Requested',
  outstanding: 'Requested',
  partial: 'In progress',
  under_review: 'Received',
  received: 'Received',
  not_applicable: 'Not applicable',
}

const SECTION_NAMES: Record<string, string> = {
  'corporate-docs': 'Corporate Documents',
  'equity-securities': 'Equity & Securities',
  'founders-employees': 'Founders & Key Employees',
  employment: 'Employment',
  'intellectual-property': 'Intellectual Property',
  'financial-info': 'Financial Information',
  'commercial-agreements': 'Commercial Agreements',
  'legal-compliance': 'Legal & Compliance',
  'real-estate-leases': 'Real Estate & Leases',
  'debt-liabilities': 'Debt & Liabilities',
  'business-materials': 'Business Materials',
  uncategorized: 'Other',
}

const SECTION_ALIASES: Record<string, string> = {
  corporate: 'corporate-docs',
  'commercial-contracts': 'commercial-agreements',
  ip: 'intellectual-property',
  'real-estate': 'real-estate-leases',
  financial: 'financial-info',
  regulatory: 'legal-compliance',
  litigation: 'legal-compliance',
  miscellaneous: 'uncategorized',
}

function sectionName(category: string | null | undefined): string {
  if (!category) return 'Other'
  const key = SECTION_ALIASES[category] ?? category
  return (
    SECTION_NAMES[key] ??
    key
      .split('-')
      .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
      .join(' ')
  )
}

function toRequestItem(r: WireRequest): RequestItem {
  return {
    id: r.id,
    number: r.number ? `${r.number.group}.${r.number.row}` : null,
    title: r.title || r.description,
    section: sectionName(r.category),
    category: r.category ?? null,
    status: STATUS_LABELS[r.status] ?? 'Requested',
    response: r.responseText ?? null,
    resolution:
      r.resolution === 'will_not_produce' || r.resolution === 'to_be_provided_at_closing' ? r.resolution : null,
    documentIds: r.fulfilledByDocumentIds ?? [],
  }
}

function toDocument(d: WireDocument): DocumentSummary {
  return {
    id: d.id,
    name: d.name,
    fileName: d.file_name ?? undefined,
    status: d.status,
    processingPhase: d.processing_phase ?? null,
    folderPath: d.folder_path || null,
    indexNumber: d.vault_index_number ?? null,
    version: d.version ?? 1,
    externalSource: d.external_source ?? null,
    createdAt: d.created_at,
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly networkReason?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(detail)
    this.name = 'ApiError'
  }
}

/** The most rows one query page returns; the server holds the same cap. */
export const QUERY_MAX_LIMIT = 500

/** The largest query body the server accepts, in bytes of UTF-8 JSON. */
export const QUERY_MAX_BYTES = 262_144

/** The most entries any one list in a query may hold; the server holds the same cap. */
export const QUERY_MAX_LIST = 500

function longestList(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0
  const children = Array.isArray(value) ? value : Object.values(value)
  let longest = Array.isArray(value) ? value.length : 0
  for (const child of children) longest = Math.max(longest, longestList(child))
  return longest
}

export type QueryOperation = 'schema' | 'find' | 'aggregate' | 'count' | 'distinct' | 'read'

/** One `/query` request. `filter`, `pipeline`, `projection` and `sort` are
    Mongo documents, sent as written. */
export interface QueryRequest {
  operation: QueryOperation
  deals: 'all' | string[]
  collection?: string
  filter?: Record<string, unknown>
  pipeline?: unknown[]
  projection?: Record<string, unknown>
  sort?: Record<string, unknown>
  field?: string
  skip?: number
  limit?: number
}

/** One page of query results. */
export interface QueryPage {
  items: Record<string, unknown>[]
  total: number
  hasMore: boolean
}

/** A field `query schema` describes, and how many rows have it filled. */
export interface SchemaField {
  name: string
  type: string
  description: string
  filled: number
  of: number
}

/** A path a `$search` on the collection may name, and the operators it takes. */
export interface SchemaSearchPath {
  path: string
  operators: string[]
  description: string
}

/** A collection `query schema` describes. One the key can't open has
    `available: false` and says why in `unavailableReason`. */
export interface SchemaCollection {
  name: string
  description: string
  available: boolean
  unavailableReason: string | null
  fields: SchemaField[]
  searchPaths?: SchemaSearchPath[]
}

export function tooManyQueries(retryAfterSeconds: number | undefined): string {
  return retryAfterSeconds === undefined
    ? 'Too many queries. Try again in a minute.'
    : `Too many queries. Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`
}

const NEVER_CONNECTED_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
])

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

const API_PREFIX = '/api/v1'

export function unquotedEtag(res: Response): string | undefined {
  return res.headers.get('etag')?.replace(/"/g, '')
}

function userAgent(): string {
  return `@magelegal/cli/${cliVersion()}`
}

/** How this client authenticates: an API key (data commands) or a user JWT (making a key). */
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
    this.auth = typeof auth === 'string' ? { kind: 'apiKey', key: auth } : auth
  }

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

  getContext(): Promise<KeyContext> {
    return this.request<KeyContext>('GET', '/cli/context')
  }

  async listDocuments(roomId: string): Promise<DocumentSummary[]> {
    const docs: DocumentSummary[] = []
    for (let skip = 0; ; skip += DOCUMENT_PAGE) {
      const page = await this.request<{ documents: WireDocument[]; has_more?: boolean }>(
        'GET',
        `/projects/${roomId}/documents?document_type=vault&exclude_shortcuts=true&skip=${skip}&limit=${DOCUMENT_PAGE}`,
      )
      docs.push(...page.documents.map(toDocument))
      if (!page.has_more || page.documents.length === 0) return docs
    }
  }

  getDocumentUrl(documentId: string): Promise<DocumentUrl> {
    return this.request<DocumentUrl>('GET', `/documents/${documentId}/download-url?intent=download`)
  }

  async initiateDocumentUpload(
    roomId: string,
    file: { filename: string; fileSize: number; contentType?: string; folderPath?: string | null },
  ): Promise<DocUploadPlan> {
    const plan = await this.request<WireUploadPlan>('POST', `/uploads/multipart/initiate?project_id=${roomId}`, {
      json: {
        filename: file.filename,
        fileSize: file.fileSize,
        contentType: file.contentType || 'application/octet-stream',
        folderPath: file.folderPath ?? null,
        documentType: 'vault',
      },
    })
    if (plan.transfer_mode === 'incremental') throw new ApiError(400, ARCHIVE_TOO_LARGE)
    return {
      uploadId: plan.upload_id,
      chunkSize: plan.chunk_size,
      totalParts: plan.total_parts,
      presignedUrls: plan.presigned_urls,
    }
  }

  async signDocumentUploadPart(roomId: string, uploadId: string, partNumber: number): Promise<{ presignedUrl: string }> {
    const signed = await this.request<{ presigned_url: string }>(
      'POST',
      `/uploads/multipart/${uploadId}/sign-part?project_id=${roomId}`,
      { json: { partNumber } },
    )
    return { presignedUrl: signed.presigned_url }
  }

  async relayDocumentUploadPart(
    roomId: string,
    uploadId: string,
    partNumber: number,
    body: Uint8Array,
  ): Promise<string> {
    let res: Response
    try {
      res = await fetch(
        `${this.baseUrl}${API_PREFIX}/uploads/multipart/${uploadId}/part/${partNumber}?project_id=${roomId}`,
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
    const etag = unquotedEtag(res)
    if (!etag) throw new ApiError(res.status, 'The API returned no ETag for the relayed part')
    return etag
  }

  async completeDocumentUpload(roomId: string, uploadId: string, parts: DocUploadPart[]): Promise<{ id: string }> {
    const done = await this.request<{ document_id: string }>(
      'POST',
      `/uploads/multipart/${uploadId}/complete?project_id=${roomId}`,
      { json: { parts } },
    )
    return { id: done.document_id }
  }

  createFolder(roomId: string, folderPath: string): Promise<FolderResult> {
    return this.request<FolderResult>('POST', `/projects/${roomId}/folders`, { json: { path: folderPath } })
  }

  deleteFolder(roomId: string, folderPath: string): Promise<FolderResult> {
    return this.request<FolderResult>('DELETE', `/projects/${roomId}/folders?path=${encodeURIComponent(folderPath)}`)
  }

  async deleteDocument(documentId: string): Promise<void> {
    await this.request<unknown>('DELETE', `/documents/${documentId}`)
  }

  async listRequests(roomId: string): Promise<RequestItem[]> {
    const items: RequestItem[] = []
    for (let skip = 0; ; skip += REQUEST_PAGE) {
      const page = await this.request<{ requests: WireRequest[]; total: number }>(
        'GET',
        `/projects/${roomId}/document-requests?sort_by=created_at&sort_order=asc&skip=${skip}&limit=${REQUEST_PAGE}`,
      )
      items.push(...page.requests.map(toRequestItem))
      if (page.requests.length < REQUEST_PAGE || items.length >= page.total) return items
    }
  }

  async attachToRequest(roomId: string, requestId: string, documentIds: string[]): Promise<RequestItem> {
    const item = await this.request<WireRequest>(
      'POST',
      `/projects/${roomId}/document-requests/${requestId}/fulfill`,
      { json: { addDocumentIds: documentIds, partial: false } },
    )
    return toRequestItem(item)
  }

  async createRequest(roomId: string, item: NewRequestItem): Promise<RequestItem> {
    const created = await this.request<WireRequest>('POST', `/projects/${roomId}/document-requests`, {
      json: {
        title: item.title,
        description: item.description || item.title,
        category: item.category ?? null,
        practiceGroup: 'corporate',
        requestedByName: '',
        requestDirection: 'internal',
        requestedFrom: '',
      },
    })
    return toRequestItem(created)
  }

  async respondToRequest(
    roomId: string,
    item: RequestItem,
    response: { text: string; markReceived: boolean },
  ): Promise<RequestItem> {
    const promote = response.markReceived && item.status !== 'Received'
    const answered = await this.request<WireRequest>(
      'PUT',
      `/projects/${roomId}/document-requests/${item.id}/status`,
      {
        json: {
          responseText: response.text,
          ...(promote ? { status: 'received' } : {}),
          expected: { responseText: item.response },
        },
      },
    )
    return toRequestItem(answered)
  }

  async listRooms(): Promise<Room[]> {
    const rooms: Room[] = []
    for (let skip = 0; ; skip += PROJECT_PAGE) {
      const page = await this.request<{ projects: WireProject[]; total: number }>(
        'GET',
        `/projects?skip=${skip}&limit=${PROJECT_PAGE}`,
      )
      rooms.push(...page.projects.map((p) => ({ id: p.id, name: p.name, documentCount: p.documentCount ?? 0 })))
      if (page.projects.length < PROJECT_PAGE || rooms.length >= page.total) return rooms
    }
  }

  mintApiKey(name: string, idempotencyKey: string): Promise<MintedApiKey> {
    return this.request<MintedApiKey>('POST', '/api-keys', {
      json: { name, access: ['download', 'organize'], idempotencyKey },
    })
  }

  revokeApiKey(keyId: string): Promise<void> {
    return this.request<void>('POST', `/api-keys/${keyId}/revoke`, { expectEmpty: true })
  }

  async query(body: QueryRequest): Promise<QueryPage> {
    if (body.limit !== undefined && !(Number.isInteger(body.limit) && body.limit >= 1 && body.limit <= QUERY_MAX_LIMIT)) {
      throw new ApiError(422, `The limit must be a whole number from 1 to ${QUERY_MAX_LIMIT}.`)
    }
    if (body.skip !== undefined && !(Number.isInteger(body.skip) && body.skip >= 0)) {
      throw new ApiError(422, 'The skip must be a whole number, 0 or more.')
    }
    const json = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined))
    const longest = longestList(json)
    if (longest > QUERY_MAX_LIST) {
      throw new ApiError(
        422,
        `A list in this query has ${longest} entries, and a list can hold at most ${QUERY_MAX_LIST}. Split it across several queries.`,
      )
    }
    const bytes = Buffer.byteLength(JSON.stringify(json), 'utf8')
    if (bytes > QUERY_MAX_BYTES) {
      throw new ApiError(
        413,
        `This query is ${Math.ceil(bytes / 1024)} KB, and a query can be at most ${QUERY_MAX_BYTES / 1024} KB. Split it across several queries.`,
      )
    }
    try {
      return await this.request<QueryPage>('POST', '/query', { json })
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        throw new ApiError(429, tooManyQueries(err.retryAfterSeconds), undefined, err.retryAfterSeconds)
      }
      throw err
    }
  }
}

/**
 * The server's public WorkOS client id, the OAuth bootstrap. Standalone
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

export async function finishFirmChoice(
  baseUrl: string,
  pendingToken: string,
  organizationId: string,
): Promise<TokenGrant> {
  let res: Response
  try {
    res = await fetch(`${baseUrl}${API_PREFIX}/cli/organization-selection`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': userAgent() },
      body: JSON.stringify({ pendingAuthenticationToken: pendingToken, organizationId }),
    })
  } catch (err) {
    throw toFetchApiError(baseUrl, err as Error)
  }
  if (!res.ok) throw await toApiError(res)
  const session = (await res.json()) as { accessToken: string; refreshToken: string; email?: string | null }
  return {
    access_token: session.accessToken,
    refresh_token: session.refreshToken,
    user: session.email ? { email: session.email } : undefined,
  }
}

function hasMessage(detail: unknown): detail is { message: string } {
  return (
    typeof detail === 'object' &&
    detail !== null &&
    'message' in detail &&
    typeof detail.message === 'string'
  )
}

async function toApiError(res: Response): Promise<ApiError> {
  let detail = res.statusText || `HTTP ${res.status}`
  try {
    const data = (await res.json()) as { detail?: unknown }
    if (typeof data?.detail === 'string') detail = data.detail
    else if (hasMessage(data?.detail)) detail = data.detail.message
    else if (data?.detail != null) detail = JSON.stringify(data.detail)
  } catch {}
  return new ApiError(res.status, detail, undefined, retryAfterSeconds(res))
}

function retryAfterSeconds(res: Response): number | undefined {
  const header = res.headers.get('retry-after')?.trim()
  if (!header) return undefined
  if (/^\d+$/.test(header)) return Number(header)
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000))
}
