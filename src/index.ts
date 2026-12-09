#!/usr/bin/env node
import { Argument, Command } from 'commander'
import { ApiError } from './client'
import { downloadCommand } from './commands/dataroom/download'
import { importFilesCommand, importFoldersCommand, importsCommand } from './commands/dataroom/imports'
import { lsCommand } from './commands/dataroom/ls'
import { loginCommand } from './commands/dataroom/login'
import { logoutCommand } from './commands/dataroom/logout'
import { mcpCommand } from './commands/dataroom/mcp'
import { mkdirCommand } from './commands/dataroom/mkdir'
import { queryCommand } from './commands/dataroom/query'
import { requestsAddCommand, requestsCommand } from './commands/dataroom/requests'
import { requestsRespondCommand } from './commands/dataroom/respond'
import { rmCommand } from './commands/dataroom/rm'
import { roomsCommand } from './commands/dataroom/rooms'
import {
  PROVIDERS,
  sourcesBrowseCommand,
  sourcesConnectCommand,
  sourcesSearchCommand,
} from './commands/dataroom/sources'
import { uploadCommand } from './commands/dataroom/upload'
import { useCommand } from './commands/dataroom/use'
import { CliError } from './context'
import * as output from './output'
import { cliVersion } from './version'

async function run(fn: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await fn()
  } catch (err) {
    output.printError(messageFor(err))
    process.exitCode = 1
  }
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

function messageFor(err: unknown): string {
  if (err instanceof CliError) return err.message
  if (err instanceof ApiError) {
    if (err.status === 0) return err.detail
    if (err.status === 401) {
      return `Unauthorized: ${err.detail} Run \`mage login\` again, or check MAGE_API_KEY.`
    }
    if (err.status === 403 || err.status === 409) return err.detail
    if (err.status === 404) {
      return `Not found: ${err.detail}. You may not be on this deal, or it no longer exists.`
    }
    if (err.status === 503) {
      return `${err.detail} Your key is fine.`
    }
    return `API error ${err.status}: ${err.detail}`
  }
  return err instanceof Error ? err.message : String(err)
}

const program = new Command()

program
  .name('mage')
  .description('Upload and organize a Mage data room, for humans and AI agents.')
  .version(cliVersion(), '-v, --version', 'Print the CLI version')
  .option('--json', 'Machine-readable JSON output', false)
  .option('--api-url <url>', 'Override the Mage API base URL')
  .addHelpText(
    'before',
    `Quickstart:
  mage login                   sign in via your browser
  mage upload ./diligence      mirror a folder into the data room
  mage ls                      see what's there
  mage requests                see the deal's Request List
`,
  )

program.hook('preAction', (_program, action) => {
  output.setJsonMode(Boolean(action.optsWithGlobals().json))
})

program
  .command('version')
  .helpGroup('General:')
  .description('Print the CLI version')
  .action(() => output.out(cliVersion()))

program.addHelpCommand(
  new Command('help').argument('[command]').helpGroup('General:').description('Display help for a command'),
)

program
  .command('login')
  .helpGroup('Data room:')
  .argument('[key]', 'API key. Skips the browser flow (also read from MAGE_API_KEY)')
  .option('--room <deal>', 'Use this deal (id or name) without prompting')
  .option('--with-key', 'Paste an API key at a hidden prompt (keeps it out of shell history)')
  .option('--no-browser', 'Print the approval URL instead of opening a browser')
  .option('--org <id>', 'Sign in to this organization when you are in more than one. Other organizations stay signed in.')
  .description('Sign in via your browser (or store an API key) and choose a deal')
  .action((key, _opts, cmd) => {
    const opts = cmd.optsWithGlobals()
    return run(() => loginCommand(key, { ...opts, noBrowser: opts.browser === false }))
  })

program
  .command('logout')
  .helpGroup('Data room:')
  .option('--org <organization>', 'Sign out of one organization (id or name) and stay signed in to the others')
  .description('Sign out: revoke the CLI’s keys where possible and clear this machine')
  .action((_opts, cmd) => run(() => logoutCommand(cmd.optsWithGlobals())))

program
  .command('rooms')
  .helpGroup('Data room:')
  .description('List the deals you can upload into')
  .action((_opts, cmd) => run(() => roomsCommand(cmd.optsWithGlobals())))

program
  .command('use')
  .helpGroup('Data room:')
  .argument('[deal]', 'Deal id or name to upload into. Leave out to see the deal in use and its id')
  .option('--org <organization>', 'Switch to this organization (id or name) first. Without a deal, only switch')
  .description('Switch which deal this machine uploads into, or which organization it works in')
  .action((room, _opts, cmd) => run(() => useCommand(room, cmd.optsWithGlobals())))

program
  .command('upload')
  .helpGroup('Data room:')
  .argument('<paths...>', 'Files or directories to upload')
  .option('--to <folder>', 'Destination folder in the room (created as needed)')
  .description('Upload files or whole folders, mirroring their structure')
  .action((paths, _opts, cmd) => run(() => uploadCommand(paths, cmd.optsWithGlobals())))

const requests = program
  .command('requests')
  .helpGroup('Data room:')
  .description('Show the Request List by section: each request\'s number, title and status')
  .action((_opts, cmd) => run(() => requestsCommand(cmd.optsWithGlobals())))

requests
  .command('add')
  .argument('<title>', 'The request\'s title, e.g. "Board Minutes"')
  .option('--section <name>', 'File it under this section, as `mage requests` names it')
  .option('--description <text>', 'What the request asks for, in a sentence')
  .description('Add a request to the Request List')
  .action((title, _opts, cmd) => run(() => requestsAddCommand(title, cmd.optsWithGlobals())))

requests
  .command('respond')
  .argument('<request>', 'The request\'s number (e.g. 2.3) or id, from `mage requests`')
  .argument('[files...]', 'Files or folders to upload and link to the request')
  .option('--doc <document>', 'Link a document already in the data room, by id, name, or folder/name. Repeat for more.', collect)
  .option('--text <text>', 'A written response')
  .option('--received', 'The text answers the request: mark it Received')
  .option('--to <folder>', 'Folder for the uploaded files (created as needed)')
  .description('Respond to a request with new files, documents already in the data room, text, or any mix')
  .action((request, files, _opts, cmd) => run(() => requestsRespondCommand(request, files, cmd.optsWithGlobals())))

program
  .command('ls')
  .helpGroup('Data room:')
  .argument('[folder]', 'Limit the listing to this folder and its subfolders')
  .description('List the documents in the room, grouped by folder')
  .action((folder, _opts, cmd) => run(() => lsCommand(folder, cmd.optsWithGlobals())))

program
  .command('download')
  .helpGroup('Data room:')
  .argument('[target]', "A folder (recursive), a document (id, name, or folder/name), or '.'/nothing for the whole room")
  .argument('[dest]', 'Local destination directory (defaults to ./<room-or-folder-name>)')
  .description('Download documents, mirroring the room folder structure locally')
  .action((target, dest, _opts, cmd) => run(() => downloadCommand(target, dest, cmd.optsWithGlobals())))

program
  .command('mkdir')
  .helpGroup('Data room:')
  .argument('<folder>', 'Folder path to create (e.g. 01-Corporate/Charters)')
  .description('Create an empty folder in the room')
  .action((folder, _opts, cmd) => run(() => mkdirCommand(folder, cmd.optsWithGlobals())))

program
  .command('query')
  .helpGroup('Data room:')
  .argument('<sql>', 'One SQL SELECT statement, or - to read it from stdin')
  .description("Ask your rooms' documents, links, folders, requests and parties one SQL question, without changing anything")
  .addHelpText(
    'after',
    `
One question reads every room this key can open in its organization, and only what you can see in Mage. Start
with SELECT * FROM tables and SELECT * FROM columns: they say how many rows you have and how wide each column
is. A question loads only the columns it names, up to 64 MB, and an answer holds at most 500 rows or 40 KB;
a cut answer ends with a note saying it is not the whole answer, and one that reaches the SQL's own LIMIT
with a note that more rows may exist.
A search() returns at most 5,000 matches and highlights the 100 best of each search string. One used only for
its room_id counts at any size, as one count(*) or one count per room with
SELECT s.room_id, count(*) FROM search('<words>') s GROUP BY s.room_id, even inside a subquery, WITH or UNION.

Tables: rooms, documents, folders, document_relationships, requests, parties. Every row has room_id, its
room's id. To ask about one room, add WHERE room_id = '<id>', and a table joined ON its room_id = d.room_id
takes d's rooms; \`mage use\` shows the current room's id, and
SELECT id, name FROM rooms WHERE name ILIKE '%seed%' finds one by name. DESCRIBE <table> lists a table's columns,
their types and what each holds.

search('<words>') finds the documents that use every word, ranked; words in double quotes must stand together,
as in search('"laws of the State of Delaware" governed'). Search for a clause's own words, never its heading:
headings match few documents. To tally a clause across every room with no list, first read the highlights of
search('governed "laws of"') to find which places appear, then count each phrase in its own search(), like
search('"laws of the State of Delaware" governed'), and join the counts with UNION ALL. To find a clause across
many rooms, search its defined term or operative words and read the few matching documents with text(), rather
than batching rooms to see every highlight. A highlight is a fragment of at most 300 characters, so read the whole
clause with text('<document id>'), which returns a document's text block by block, with a key that can download.
One question reads at most 20 documents and 20,000 blocks with text(); a WHERE on the blocks' content, type, page
or block in the same SELECT counts only the blocks it keeps.

Examples:
  mage query "SELECT id, name FROM rooms"
  mage query "SELECT detected_document_type, count(*) AS n FROM documents WHERE room_id = '<id>' GROUP BY ALL ORDER BY n DESC"
  mage query "SELECT d.name, s.rank FROM search('change of control') s JOIN documents d ON d.id = s.document_id ORDER BY s.rank"
  mage query - < question.sql
`,
  )
  .action((sql, _opts, cmd) => run(() => queryCommand(sql, cmd.optsWithGlobals())))

const provider = () => new Argument('<provider>', 'Where the files live').choices(PROVIDERS)

const sources = program
  .command('sources')
  .helpGroup('Data room:')
  .description('Find folders and files in your connected SharePoint, OneDrive, Google Drive, Dropbox or Box')

sources
  .command('search')
  .addArgument(provider())
  .argument('<query>', 'Words in the folder or file name')
  .option('--kinds <kinds>', 'folders, files, or all', 'all')
  .option('--cursor <cursor>', 'The cursor a previous search printed, for more matches')
  .description('Search a connected account for folders and files by name, with their ids')
  .action((p, q, _opts, cmd) => run(() => sourcesSearchCommand(p, q, cmd.optsWithGlobals())))

sources
  .command('browse')
  .addArgument(provider())
  .argument('[folder-id]', 'The folder to browse, from search or an earlier browse. Leave out for the top level')
  .description("List a folder's folders and files, with their ids")
  .action((p, folderId, _opts, cmd) => run(() => sourcesBrowseCommand(p, folderId, cmd.optsWithGlobals())))

sources
  .command('connect')
  .addArgument(provider())
  .description('Print the link that connects an account to Mage')
  .action((p, _opts, cmd) => run(() => sourcesConnectCommand(p, cmd.optsWithGlobals())))

const importCommand = program
  .command('import')
  .helpGroup('Data room:')
  .description('Copy folders or files from a connected account into the deal in use. Mage fetches them itself')

importCommand
  .command('folders')
  .addArgument(provider())
  .argument('<folder-ids...>', 'Folder ids, from `mage sources search` or `browse`')
  .option('--to <folder>', "Folder in the data room for these folders' contents. Mage creates it if missing")
  .option('--no-subfolders', 'Leave out their subfolders')
  .description('Copy whole folders: one import each')
  .action((p, ids, _opts, cmd) => run(() => importFoldersCommand(p, ids, cmd.optsWithGlobals())))

importCommand
  .command('files')
  .addArgument(provider())
  .argument('<file-ids...>', 'File ids, from `mage sources search` or `browse`')
  .option('--to <folder>', 'Folder in the data room for these files. Mage creates it if missing')
  .description('Copy chosen files, as one import')
  .action((p, ids, _opts, cmd) => run(() => importFilesCommand(p, ids, cmd.optsWithGlobals())))

program
  .command('imports')
  .helpGroup('Data room:')
  .argument('[import-id]', "An import's id, to show its status and which files failed")
  .description("List the deal's recent imports, or show one")
  .action((importId, _opts, cmd) => run(() => importsCommand(importId, cmd.optsWithGlobals())))

program
  .command('mcp')
  .helpGroup('Data room:')
  .description('Run an MCP server over stdio so AI agents can operate the room (uses MAGE_API_KEY and MAGE_ROOM_ID)')
  .action((_opts, cmd) => run(() => mcpCommand(cmd.optsWithGlobals())))

program
  .command('rm')
  .helpGroup('Data room:')
  .argument('<target>', 'Document name, folder/name, or id. Or a folder with --folder')
  .option('-r, --folder', 'Delete a folder, only once it holds no documents')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .description('Delete a document, or a folder with --folder')
  .action((target, _opts, cmd) => run(() => rmCommand(target, cmd.optsWithGlobals())))

program.parseAsync(process.argv).catch((err) => {
  output.printError(messageFor(err))
  process.exitCode = 1
})
