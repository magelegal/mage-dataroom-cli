import { ApiError, FORCE_HINT, type MageClient } from '../client'
import { CliError } from '../context'
import type { McpTool } from '../mcp'
import { joinFolder } from '../walk'
import {
  AFTER_CONNECTING,
  FOLLOW_IMPORT,
  fromSource,
  OWNERS,
  repeats,
  SAME_NAME_DOCUMENTS,
  SAME_TITLE_REQUESTS,
  SEVERAL_RESULTS,
  UNDO_WITH,
  UNENDED_IMPORTS,
  withNote,
} from './notes'
import { canBeNull, requireInputs, roomOf, servedSchema, sharedTool } from './schemas'

/** A client on this machine's key, and the room it has chosen, if any. */
export interface KeyRoom {
  client: MageClient
  roomId?: string
}

type Args = Record<string, unknown>

export const BATCH = 5

export const ONE_ANSWER = 'Send documents or text, not both. Call respond_to_request once for each.'
export const NO_ANSWER = 'Send documents to link or text to write. respond_to_request was given neither.'
export const NO_CHANGE =
  'Send at least one change: title, description, category, priority, status, responseText, dueDate, requestedDay, receivedDay or assignedToUserId. update_request was given none.'

export const INCLUDE_DOCUMENTS_HINT =
  'If the person asked for those documents to be deleted too, call delete_folder again with includeDocuments true.'

const DOCUMENT_FIELDS = ['id', 'name', 'file_name', 'folder_path', 'status', 'processing_phase', 'vault_index_number', 'created_at']
const ROOM_FIELDS = ['id', 'name', 'clientMatter', 'targetCompanyName', 'documentCount', 'status']
const REQUEST_FIELDS = [
  'id',
  'number',
  'groupNumber',
  'groupName',
  'title',
  'description',
  'category',
  'status',
  'priority',
  'responseText',
  'fulfilledByDocumentIds',
  'resolution',
  'requestedDay',
  'dueDate',
  'receivedDay',
  'assignedToUserId',
  'assignedToName',
]
const REQUEST_EDITS = [
  'title',
  'description',
  'category',
  'priority',
  'status',
  'responseText',
  'dueDate',
  'requestedDay',
  'receivedDay',
  'assignedToUserId',
]
const CLEARED_WHEN_EMPTY = ['responseText', 'assignedToUserId']
const UNDONE_FIELDS = ['deletionId', 'status', 'documentCount', 'folderCount']
const PERSON_FIELDS = ['id', 'fullName', 'email', 'dealTeam']

function text(a: Args, key: string): string {
  const value = a[key]
  return typeof value === 'string' ? value : ''
}

function maybeText(a: Args, key: string): string | undefined {
  const value = a[key]
  return typeof value === 'string' && value ? value : undefined
}

function whole(a: Args, key: string, fallback: number): number {
  const value = a[key]
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback
}

function rows(a: Args, key: string): Args[] {
  const value = a[key]
  return Array.isArray(value) ? value.filter((row): row is Args => typeof row === 'object' && row !== null) : []
}

function strings(a: Args, key: string): string[] {
  const value = a[key]
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function only(row: unknown, fields: string[]): unknown {
  if (typeof row !== 'object' || row === null) return row
  const source = row as Record<string, unknown>
  return Object.fromEntries(fields.filter((f) => f in source).map((f) => [f, source[f]]))
}

function trimmedPage(page: Record<string, unknown>, key: string, fields: string[]): unknown {
  const list = page[key]
  return Array.isArray(list) ? { ...page, [key]: list.map((row) => only(row, fields)) } : page
}

function page(a: Args): { skip: number; limit: number } {
  return { skip: whole(a, 'skip', 0), limit: whole(a, 'limit', 100) }
}

/** Run one route call per item, five at a time; a refused item reports why and the rest go on. */
export async function each<T>(items: T[], one: (item: T) => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const outcomes: Record<string, unknown>[] = []
  for (let start = 0; start < items.length; start += BATCH) {
    const batch = items.slice(start, start + BATCH)
    const settled = await Promise.allSettled(batch.map(one))
    settled.forEach((outcome, i) => {
      const input = batch[i]
      if (outcome.status === 'fulfilled') outcomes.push({ input, result: outcome.value })
      else if (outcome.reason instanceof ApiError && outcome.reason.status >= 400) {
        outcomes.push({ input, error: outcome.reason.detail })
      } else throw outcome.reason
    })
  }
  return outcomes
}

interface SharedTool {
  name: string
  description: string
  run: (key: KeyRoom, args: Args) => Promise<unknown>
}

const QUERY_DESCRIPTION = [
  "Answers questions about the documents, folders, requests and parties in every room the signed-in person can open, by running one statement (SELECT, DESCRIBE or SUMMARIZE) in DuckDB SQL, version 2.0, against Mage's query API. For counting, comparing or searching across rooms, and for reading the words inside documents. It covers only the rows that person may see, and it changes nothing in the rooms. Returns the columns and rows.",
  '',
  'Tables. Every row about a room has room_id, the room it belongs to; ids are text.',
  '- tables(table_name, rows, full_mb, description) and columns(table_name, column_name, type, meaning, typical_bytes, max_bytes, long)',
  '- rooms(id, room_id, name, created_at)',
  "- documents(id, room_id, vault_index_number, name, agreement_name, detected_document_type (Mage's type code, the column to group and count by), document_type_label (free text), is_legal_contract, detected_parties, agreement_date, fully_executed (null means not checked, never unsigned), folder_path, folder_ancestors, status, created_at)",
  '- folders(room_id, path, name, parent_path)',
  '- document_relationships(id, room_id, document_id, parent_document_id, relationship, ordinal)',
  "- requests(id, room_id, number, group_number (the asking group's own number, shown only to the room's team), title, description, category, document_type, practice_group, request_direction, requested_from, requested_day (usually null; created_at is always set), due_date, priority, status, fulfillment, review, is_open, fulfilled_by_document_ids, received_from, received_day, source_document_id, resolution, created_at, updated_at)",
  '- parties(id, room_id, party_id (unique only within its room; display_name matches across rooms), display_name, kind)',
  "tables and columns list how many rows each table has and how wide each column is, which shows what a statement would load before it runs. DESCRIBE <table> lists a table's columns, types and meanings without loading it. SUMMARIZE reads every column, so over many rooms it can pass the size limit; for one room: SUMMARIZE SELECT * FROM documents WHERE room_id = '<id>'.",
  '',
  "Rooms. One statement reads every room the person can open, which can be hundreds. A table, or a search(), reads fewer rooms when its own WHERE has quoted ids: room_id = '<id>' or room_id IN ('<id>', ...), written d.room_id when the statement joins. A table joined ON its room_id = d.room_id takes d's rooms, and so does document_relationships joined ON r.document_id = d.id or r.parent_document_id = d.id. A search() narrows only by its own s.room_id. A range, a subquery or an OR doesn't narrow. WHERE name ILIKE '%…%' finds a room by name.",
  '',
  "Size. The tables one statement loads may hold at most 64 MB, and only the columns the SQL names are loaded. An answer holds at most 500 rows or 40 KB, cut at a whole row. A cut answer has truncated true, shown (the rows it holds) and a note, and is only the first rows of the result. An answer that reaches the SQL's own LIMIT has a note too: more rows may exist. totalRows counts the rows the SQL produced after its own LIMIT, not how many exist in the rooms; count(*) gives that. Aggregates, and pages with ORDER BY … LIMIT/OFFSET, stay within the size of an answer.",
  '',
  "Words. Two functions read the documents' words, and columns describes what they return:",
  '- search(\'<words>\') returns (document_id, room_id, rank, highlight, why_no_highlight), rank 1 for the best match. A document matches when it holds every word anywhere in it. Words in double quotes must stand together and in that order: search(\'"laws of the State of Delaware" governed\') finds the phrase and the word. Few documents repeat a clause\'s heading, so the clause\'s own words match more. One search lists at most 5,000 matches (1,000 when this person sees only some folders of a room), and one that matches more is refused. A search() whose only column in use is room_id has no such limit in rooms this person sees whole, in a subquery, WITH, UNION or HAVING too, so it can count any number of matches: SELECT count(*) FROM search(\'<words>\'), or SELECT s.room_id, count(*) AS n FROM search(\'<words>\') s GROUP BY s.room_id. The ids of more matches can be listed in batches of rooms whose counts add up to 5,000 or fewer. highlight holds passages for the 100 best matches of each distinct search string in the statement, in documents this person may download without a watermark; on every other row it is null and why_no_highlight says why. A highlight passage is a fragment of at most 300 characters, often cut mid-sentence; text(\'<document id>\') reads the document\'s own text, where the rest of the clause is. One statement calls search() at most 5 times.',
  "- text('<document id>', ...) returns (document_id, page, block, type, content), block by block. It needs download access without a watermark. One statement reads at most 20 documents across all its text() calls, and at most 20,000 blocks; when one text() call's SELECT has a WHERE on content LIKE or ILIKE, type, page or block, only the blocks it keeps count.",
  "Both take quoted text, never a column or an expression. The room's activity records each document whose words an answer shows, as it does when a person opens one.",
  '',
  'Limits. 30 statements a minute for one person, and 4 at once for an organization (on the free plan, 10 a minute and 1 at once). A refused statement returns the reason and what would be accepted.',
  '',
  'Examples:',
  "1. A room by name, then its documents by type: SELECT id, name FROM rooms WHERE name ILIKE '%series a%', then SELECT detected_document_type, count(*) AS n FROM documents WHERE room_id = '<id>' GROUP BY ALL ORDER BY n DESC LIMIT 20",
  "2. The documents in one room that hold some words, best match first: SELECT d.name, s.rank, s.highlight FROM search('change of control') s JOIN documents d ON d.id = s.document_id WHERE s.room_id = '<id>' AND d.room_id = '<id>' ORDER BY s.rank LIMIT 20",
  "3. One document's text, block by block (a long one takes several pages, with LIMIT/OFFSET): SELECT page, type, content FROM text('<document id>') ORDER BY block",
  "4. Highlights as plain text: SELECT array_to_string(list_transform(h.texts, lambda t: t.value), '') FROM search('<words>') s, unnest(s.highlight) AS u(h)",
  '5. A count of the documents that name each state\'s laws, across every room. The highlights of search(\'governed "laws of"\') show places that appear in the best matches; this counts the documents that match each one (rooms is how many rooms they are in): SELECT \'Delaware\' AS law, count(*) AS documents, count(DISTINCT s.room_id) AS rooms FROM search(\'"laws of the State of Delaware" governed\') s UNION ALL SELECT \'New York\', count(*), count(DISTINCT s.room_id) FROM search(\'"laws of the State of New York" governed\') s; and this lists the rooms with the most of those documents: SELECT s.room_id, count(*) AS n FROM search(\'"laws of the State of Delaware" governed\') s GROUP BY s.room_id ORDER BY n DESC LIMIT 100',
].join('\n')

const SHARED: SharedTool[] = [
  {
    name: 'list_rooms',
    description:
      "Lists the rooms (deals) the signed-in person can open in Mage, newest first, with each room's id and name. For finding a room's id, which the calls that work in one room take. Returns one page, with total saying how many rooms there are.",
    run: async ({ client }, a) => trimmedPage(await client.roomsPage(page(a)), 'projects', ROOM_FIELDS),
  },
  {
    name: 'list_documents',
    description:
      "Lists the documents in one room: each one's id, name, folder, processing status and index number. With a folder, lists only that folder and what is beneath it. For seeing what a room holds and finding a document's id. Names can repeat in a room; ids can't. Returns one page and whether there are more.",
    run: async ({ client, roomId }, a) => {
      const found = await client.documentsPage(roomOf(a, roomId), { ...page(a), folder: maybeText(a, 'folder') })
      return withNote(
        trimmedPage(found, 'documents', DOCUMENT_FIELDS),
        SAME_NAME_DOCUMENTS,
        repeats(found.documents, 'name'),
      )
    },
  },
  {
    name: 'create_folder',
    description:
      'Creates a folder in a room, with any missing parent folders. If the folder already exists, nothing changes.',
    run: async ({ client, roomId }, a) => {
      const folderPath = joinFolder(text(a, 'folderPath'))
      if (!folderPath) throw new CliError('`folderPath` is required.')
      return client.createFolder(roomOf(a, roomId), folderPath)
    },
  },
  {
    name: 'get_download_url',
    description:
      "Returns a short-lived link that downloads one document's file. For getting the file itself. The room's activity records that the link was given; nothing in the room changes. Fails when the person's access to the room doesn't include downloading.",
    run: ({ client }, a) => client.getDocumentUrl(encodeURIComponent(text(a, 'document_id'))),
  },
  {
    name: 'delete_document',
    description:
      "Deletes one document from its room, for everyone in the room. An email's attachments are deleted with it. The answer carries a deletionId and undoForSeconds: the delete can be undone with that id for that many seconds, and after that it is permanent. One exception: when the document has a copy filed elsewhere in the room, it moves to where the copy was and the copy is removed. The answer then carries keptDocumentIds and no deletionId, and the change can't be undone. Refused unless the person has allowed deleting.",
    run: async ({ client }, a) => {
      const deleted = await client.deleteDocument(text(a, 'document_id'))
      return withNote(deleted, UNDO_WITH, Boolean(deleted.deletionId))
    },
  },
  {
    name: 'delete_folder',
    description:
      'Deletes one folder and its subfolders, for everyone in the room. A folder that holds documents, itself or in its subfolders, is refused with how many it holds, unless includeDocuments is true. With includeDocuments true, those documents are deleted too, and the answer carries a deletionId and undoForSeconds: the delete can be undone with that id for that many seconds, and after that it is permanent. A document in it that also has a copy filed outside the folder moves to where that copy was instead, and that can\'t be undone. Deleting a folder that holds no documents gives no deletionId and can\'t be undone. Refused unless the person has allowed deleting. Example, deleting a folder and its documents: {"room": "<id>", "folderPath": "Corporate/Drafts", "includeDocuments": true}.',
    run: async ({ client, roomId }, a) => {
      const folderPath = joinFolder(text(a, 'folderPath'))
      if (!folderPath) throw new CliError('`folderPath` is required.')
      try {
        const { success: _done, ...deleted } = await client.deleteFolder(
          roomOf(a, roomId),
          folderPath,
          a.includeDocuments === true,
        )
        return withNote(deleted, UNDO_WITH, Boolean(deleted.deletionId))
      } catch (err) {
        throw err instanceof ApiError
          ? new ApiError(err.status, err.detail.replace(FORCE_HINT, INCLUDE_DOCUMENTS_HINT))
          : err
      }
    },
  },
  {
    name: 'undo_delete',
    description:
      "Puts back a deleted document, or a deleted folder with its documents, by the deletionId its delete returned, while that delete's undoForSeconds have not run out. After that the delete is permanent and the call fails. A deleted request can't be put back. Returns how many documents and folders come back. Refused unless the person has allowed deleting.",
    run: async ({ client, roomId }, a) =>
      only(await client.undoDelete(roomOf(a, roomId), text(a, 'deletion_id')), UNDONE_FIELDS),
  },
  {
    name: 'list_requests',
    description:
      "Lists a room's Request List: the documents and answers being asked for in the deal, oldest first. Each request carries its id, number, title, description, category, status, priority (Mage shows medium as Moderate), the ids of the documents linked to it, its written response (responseText), the days it was asked for (requestedDay), is due (dueDate) and came in (receivedDay), and its owner (assignedToUserId and assignedToName). A field nobody has filled in is left out. A request can come from a group, a set of outside people given access to the room together; for the room's own team it also carries groupNumber, the number that group knows it by, and groupName, that group's name. Returns one page, with total saying how many requests there are.",
    run: async ({ client, roomId }, a) => {
      const found = await client.requestsPage(roomOf(a, roomId), page(a))
      return withNote(trimmedPage(found, 'requests', REQUEST_FIELDS), SAME_TITLE_REQUESTS, repeats(found.requests, 'title'))
    },
  },
  {
    name: 'create_request',
    description:
      "Adds a request to a room's Request List. Mage numbers it within its category and marks it Requested. A category spelled exactly like one on the list files it there; any other starts a new category, and without one it goes under Other. Refused unless the person has allowed adding and editing requests.",
    run: async ({ client, roomId }, a) => {
      const title = text(a, 'title')
      const priority = maybeText(a, 'priority')
      const created = await client.addRequest(roomOf(a, roomId), {
        title,
        description: maybeText(a, 'description') ?? title,
        category: maybeText(a, 'category') ?? null,
        ...(priority ? { priority } : {}),
      })
      return only(created, REQUEST_FIELDS)
    },
  },
  {
    name: 'respond_to_request',
    description:
      "Answers one request on a room's Request List, either by linking documents already in the room or with a written response. For when the documents or the answer are ready. Each call takes one of the two, and is refused with both or neither. Linking keeps the documents already linked and marks the request Received. A written response replaces the earlier one and leaves the status as it is unless received is true. Returns the request as it now stands. Refused unless the person has allowed answering requests.",
    run: async ({ client, roomId }, a) => {
      const documents = strings(a, 'documents')
      const written = a.text
      if (documents.length > 0 && typeof written === 'string') throw new CliError(ONE_ANSWER)
      const room = roomOf(a, roomId)
      const request = text(a, 'request')
      if (documents.length > 0) return only(await client.linkDocumentsToRequest(room, request, documents), REQUEST_FIELDS)
      if (typeof written !== 'string') throw new CliError(NO_ANSWER)
      return only(await client.writeRequestResponse(room, request, written, a.received === true), REQUEST_FIELDS)
    },
  },
  {
    name: 'update_request',
    description:
      'Changes a request that is already on a room\'s Request List: its wording, category, priority, status, dates, owner or written response. For changing a request\'s details or fixing its wording. Only the fields sent are changed. null clears the due date, the received date, the written response or the owner. Returns the request as it now stands. Refused unless the person has allowed adding and editing requests. Changing the status, the received date or the written response also needs answering requests to be allowed. Example, making a request critical, setting the day it is due and naming its owner: {"room": "<id>", "request": "<id>", "priority": "critical", "dueDate": "2026-12-18", "assignedToUserId": "<id>"}.',
    run: async ({ client, roomId }, a) => {
      const changes = Object.fromEntries(
        REQUEST_EDITS.filter((field) => a[field] !== undefined).map((field) => [
          field,
          a[field] === null && CLEARED_WHEN_EMPTY.includes(field) ? '' : a[field],
        ]),
      )
      if (Object.keys(changes).length === 0) throw new CliError(NO_CHANGE)
      const kept = Object.keys(changes).find((field) => changes[field] === null && !canBeNull('update_request', field))
      if (kept) throw new CliError(`\`${kept}\` can be changed but not cleared. Send a new value, or leave it out.`)
      return only(await client.editRequest(roomOf(a, roomId), text(a, 'request'), changes), REQUEST_FIELDS)
    },
  },
  {
    name: 'delete_request',
    description:
      "Deletes one request from a room's Request List, for everyone in the room. This is permanent and can't be undone: its written response and comments go with it. The documents linked to it stay in the room. Refused unless the person has allowed deleting, and allowed adding and editing requests.",
    run: async ({ client, roomId }, a) => {
      const deleted = text(a, 'request')
      await client.deleteRequest(roomOf(a, roomId), deleted)
      return { deleted }
    },
  },
  {
    name: 'list_people',
    description:
      'Lists the people in a room whom the signed-in person can see in Mage, each with their id, fullName, email and dealTeam. For finding who can own a request, and their id. dealTeam is true for someone who can own a request. Two people can share a name; ids and emails tell them apart.',
    run: async ({ client, roomId }, a) => ({
      people: (await client.listPeople(roomOf(a, roomId))).map((person) => only(person, PERSON_FIELDS)),
      note: OWNERS,
    }),
  },
  {
    name: 'search_source',
    description:
      'Searches a connected cloud storage account (SharePoint, OneDrive, Google Drive, Dropbox or Box) by folder and file name, across all of it. For finding something whose name is known. Returns matching folders and files with their ids, their paths and whether they can be copied (selectable), and a cursor when there are more. Several results can have the same name; their paths tell them apart. Needs a connected account; without one the call fails and says so.',
    run: async ({ client }, a) => {
      const found = await fromSource(
        client.searchSource(text(a, 'provider'), {
          query: text(a, 'query'),
          kinds: maybeText(a, 'kinds'),
          cursor: maybeText(a, 'cursor'),
        }),
      )
      return withNote(found, SEVERAL_RESULTS, found.hits.length > 1)
    },
  },
  {
    name: 'browse_source',
    description:
      "Lists what is inside one folder of a connected cloud storage account: its folders and files with their ids and whether they can be copied (selectable). For looking around when the name isn't known. Without folder_id, lists the top level. Needs a connected account; without one the call fails and says so.",
    run: ({ client }, a) => fromSource(client.browseSource(text(a, 'provider'), maybeText(a, 'folder_id'))),
  },
  {
    name: 'connect_source',
    description:
      "Returns a link where the signed-in person can connect a cloud storage account to their Mage account. For an account Mage can't read yet. The call itself connects nothing: the account can be read only after the person opens the link and approves.",
    run: async ({ client }, a) => withNote(await client.connectSource(text(a, 'provider')), AFTER_CONNECTING),
  },
  {
    name: 'import_folders',
    description:
      'Copies whole folders from a connected cloud storage account into a room. Mage fetches the files from the account itself, so a folder can be any size. Subfolders come too unless include_subfolders is false. A folder whose selectable is false can\'t be copied whole; the folders inside it can. Files the room already holds from an earlier import of the same folder are not copied again. Needs a connected account; without one the call fails and says so. Returns, per folder, the import\'s id (workflowId), or why that folder could not start. The copying goes on after the answer. Where the account allows it, Mage then watches the folder and shows the room\'s team what changed there; it copies nothing more by itself. Example: {"room": "<id>", "provider": "sharepoint", "folders": [{"folder_id": "<id>", "folder_path": "/ExampleCo/Diligence"}]}.',
    run: async ({ client, roomId }, a) => {
      const room = roomOf(a, roomId)
      const provider = text(a, 'provider')
      const folders = await each(rows(a, 'folders'), (folder) =>
        fromSource(
          client.importFolder(provider, {
            projectId: room,
            folderId: text(folder, 'folder_id'),
            includeSubfolders: folder.include_subfolders !== false,
            folderPath: maybeText(folder, 'folder_path') ?? null,
            folderName: maybeText(folder, 'folder_name') ?? null,
            destinationFolderPath: maybeText(a, 'into') ?? null,
          }),
        ),
      )
      return withNote({ folders }, FOLLOW_IMPORT, folders.some((folder) => 'result' in folder))
    },
  },
  {
    name: 'import_files',
    description:
      'Copies chosen files from a connected cloud storage account into a room, as one import. Mage fetches them from the account itself, and they land together in one folder of the room. A file whose selectable is false can\'t be copied. Needs a connected account; without one the call fails and says so. Returns the import\'s id (workflowId). The copying goes on after the answer. Where the account allows it, Mage then watches the folder the files came from and shows the room\'s team what changed there; it copies nothing more by itself. Example: {"room": "<id>", "provider": "box", "files": [{"file_id": "<id>", "name": "Lease.pdf"}], "into": "Real Estate"}.',
    run: async ({ client, roomId }, a) => {
      const files = rows(a, 'files')
      const names = Object.fromEntries(
        files.filter((f) => maybeText(f, 'name')).map((f) => [text(f, 'file_id'), text(f, 'name')]),
      )
      const started = await fromSource(
        client.importFiles(text(a, 'provider'), {
          projectId: roomOf(a, roomId),
          fileIds: files.map((f) => text(f, 'file_id')),
          fileNames: Object.keys(names).length > 0 ? names : null,
          destinationFolderPath: maybeText(a, 'into') ?? null,
        }),
      )
      return withNote(started, FOLLOW_IMPORT)
    },
  },
  {
    name: 'list_imports',
    description:
      "Lists a room's recent imports, newest first: each one's id (workflowId), the storage service it came from and, for a folder, the folder's path there (either is null when Mage has no record of it), and, once it has finished, how many files came in and how many failed. skippedFiles were not copied, such as files the room already held from an earlier import; only syncedFiles came in. A null status means no ending is recorded yet, so the import may still be running.",
    run: async ({ client, roomId }, a) => {
      const runs = await client.listImports(roomOf(a, roomId))
      return withNote(runs, UNENDED_IMPORTS, runs.items.some((run) => !run.status))
    },
  },
  {
    name: 'get_import',
    description:
      "Returns one import's progress or result: whether it is still running, how many files came in, and each file that did not, with the reason. While status is running the import is not done and its counts can still change; it is over when status is completed or failed. skippedFiles were not copied, such as files the room already held from an earlier import; only syncedFiles came in.",
    run: ({ client }, a) => client.getImport(text(a, 'import_id')),
  },
  {
    name: 'query',
    description: QUERY_DESCRIPTION,
    run: ({ client }, a) => client.query(text(a, 'sql')),
  },
]

/** The tools Mage's remote MCP server also serves: same names, same inputs, one route each. */
export function sharedTools(keyRoom: () => Promise<KeyRoom>): McpTool[] {
  return SHARED.map((tool) => ({
    name: tool.name,
    title: sharedTool(tool.name).title,
    description: tool.description,
    inputSchema: servedSchema(tool.name),
    annotations: sharedTool(tool.name).annotations,
    handler: async (args: Args) => {
      requireInputs(tool.name, args)
      return tool.run(await keyRoom(), args)
    },
  }))
}
