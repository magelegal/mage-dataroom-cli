import { ApiError } from '../client'

export const CONNECT_LINK =
  'connect_source returns a link that connects it.'
export const AFTER_CONNECTING =
  'The person opens this link and approves. After that, search_source and browse_source can read the account.'
export const SEVERAL_RESULTS =
  'More than one result matches. When the person named one folder or file, the paths let them say which they mean.'
export const SAME_NAME_DOCUMENTS =
  'Some documents here have the same name. Their folders and ids tell them apart. When the person named one of them, they can say which they mean.'
export const SAME_TITLE_REQUESTS =
  'Some requests here have the same title. Their numbers and ids tell them apart. When the person named one of them, they can say which they mean.'
export const OWNERS =
  'update_request takes the id of someone whose dealTeam is true as assignedToUserId. When a name fits more than one person, the person asking can say who they mean.'
export const UNDO_WITH =
  'undo_delete puts this back, given this deletionId, until undoForSeconds run out.'
export const FOLLOW_IMPORT =
  "get_import takes a workflowId from this answer as import_id and returns that import's progress and result."
export const UNENDED_IMPORTS =
  'An import whose status is null may still be running. get_import takes its workflowId as import_id and says.'
/** What the ids an upload returns are for. */
export const LINK_UPLOADS = 'respond_to_request takes these document ids to link the files to a request.'

const NEEDS_CONNECTING = ['provider_auth', 'provider_scope_missing']

/** Whether two rows carry the same value under `key`. */
export function repeats(rows: unknown, key: string): boolean {
  if (!Array.isArray(rows)) return false
  const named = rows.map((row: Record<string, unknown>) => row[key]).filter(Boolean)
  return new Set(named).size < named.length
}

export function withNote(answer: unknown, note: string, when = true): unknown {
  return when && typeof answer === 'object' && answer !== null ? { ...answer, note } : answer
}

/** Reads from a cloud storage account, and says how to connect it when the API answers that it isn't. */
export async function fromSource<T>(read: Promise<T>): Promise<T> {
  try {
    return await read
  } catch (err) {
    if (err instanceof ApiError && err.errorType && NEEDS_CONNECTING.includes(err.errorType)) {
      throw new ApiError(err.status, `${err.detail} ${CONNECT_LINK}`)
    }
    throw err
  }
}
