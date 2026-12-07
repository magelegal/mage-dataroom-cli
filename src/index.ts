#!/usr/bin/env node
import { Command } from 'commander'
import { ApiError } from './client'
import { downloadCommand } from './commands/dataroom/download'
import { lsCommand } from './commands/dataroom/ls'
import { loginCommand } from './commands/dataroom/login'
import { logoutCommand } from './commands/dataroom/logout'
import { mcpCommand } from './commands/dataroom/mcp'
import { mkdirCommand } from './commands/dataroom/mkdir'
import { requestsAddCommand, requestsCommand } from './commands/dataroom/requests'
import { requestsRespondCommand } from './commands/dataroom/respond'
import { rmCommand } from './commands/dataroom/rm'
import { roomsCommand } from './commands/dataroom/rooms'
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
  .option('--org <id>', 'Sign in to this firm when you are in more than one')
  .description('Sign in via your browser (or store an API key) and choose a deal')
  .action((key, _opts, cmd) => {
    const opts = cmd.optsWithGlobals()
    return run(() => loginCommand(key, { ...opts, noBrowser: opts.browser === false }))
  })

program
  .command('logout')
  .helpGroup('Data room:')
  .description('Sign out: revoke the CLI’s key where possible and clear this machine')
  .action((_opts, cmd) => run(() => logoutCommand(cmd.optsWithGlobals())))

program
  .command('rooms')
  .helpGroup('Data room:')
  .description('List the deals you can upload into')
  .action((_opts, cmd) => run(() => roomsCommand(cmd.optsWithGlobals())))

program
  .command('use')
  .helpGroup('Data room:')
  .argument('<deal>', 'Deal id or name to upload into')
  .description('Switch which deal this machine uploads into')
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
  .command('mcp')
  .helpGroup('Data room:')
  .description('Run an MCP server over stdio so AI agents can operate the room (uses MAGE_API_KEY and MAGE_ROOM_ID)')
  .action((_opts, cmd) => run(() => mcpCommand(cmd.optsWithGlobals())))

program
  .command('rm')
  .helpGroup('Data room:')
  .argument('<target>', 'Document name, folder/name, or id. Or a folder with --folder')
  .option('-r, --folder', 'Delete a folder (its documents move to Unsorted)')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .description('Delete a document, or a folder with --folder')
  .action((target, _opts, cmd) => run(() => rmCommand(target, cmd.optsWithGlobals())))

program.parseAsync(process.argv).catch((err) => {
  output.printError(messageFor(err))
  process.exitCode = 1
})
