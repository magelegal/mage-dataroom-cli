import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Command } from 'commander'
import { MageClient } from '../client'
import { buildTools } from '../commands/dataroom/mcp'
import { priorityFrom, requestsCommand, requestsEditCommand, statusFrom } from '../commands/dataroom/requests'
import type { McpTool } from '../mcp'
import { program } from '../program'

interface Schema {
  type?: string | string[]
  description?: string
  enum?: string[]
  pattern?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  items?: Schema
  properties?: Record<string, Schema>
  required?: string[]
  examples?: Record<string, unknown>[]
}

interface Twin {
  tool: string
  command: string
  chosenBy?: string
  inputs: Record<string, string>
}

const TWINS: Twin[] = [
  { tool: 'list_rooms', command: 'rooms', inputs: {} },
  { tool: 'list_documents', command: 'ls', inputs: { folder: 'folder' } },
  { tool: 'create_folder', command: 'mkdir', inputs: { folderPath: 'folder' } },
  { tool: 'get_download_url', command: 'download', chosenBy: '--link', inputs: { document_id: 'target' } },
  { tool: 'download_document', command: 'download', inputs: { document: 'target', destDir: 'dest' } },
  { tool: 'upload_documents', command: 'upload', inputs: { paths: 'paths', folder: '--to' } },
  { tool: 'upload_documents', command: 'requests respond', inputs: { paths: 'files', folder: '--to' } },
  { tool: 'delete_document', command: 'rm', inputs: { document_id: 'target' } },
  {
    tool: 'delete_folder',
    command: 'rm',
    chosenBy: '--recursive',
    inputs: { folderPath: 'target', includeDocuments: '--recursive' },
  },
  { tool: 'undo_delete', command: 'undo', inputs: { deletion_id: 'deletion-id' } },
  { tool: 'list_people', command: 'people', inputs: {} },
  { tool: 'list_requests', command: 'requests', inputs: {} },
  {
    tool: 'create_request',
    command: 'requests add',
    inputs: { title: 'title', description: '--description', category: '--section', priority: '--priority' },
  },
  {
    tool: 'update_request',
    command: 'requests edit',
    inputs: {
      request: 'request',
      title: '--title',
      description: '--description',
      category: '--section',
      priority: '--priority',
      status: '--status',
      responseText: '--text',
      dueDate: '--due',
      requestedDay: '--requested-on',
      receivedDay: '--received-on',
      assignedToUserId: '--owner',
    },
  },
  { tool: 'delete_request', command: 'requests rm', inputs: { request: 'request' } },
  {
    tool: 'respond_to_request',
    command: 'requests respond',
    inputs: { request: 'request', documents: '--doc', text: '--text', received: '--received' },
  },
  {
    tool: 'search_source',
    command: 'sources search',
    inputs: { provider: 'provider', query: 'query', kinds: '--kinds', cursor: '--cursor' },
  },
  { tool: 'browse_source', command: 'sources browse', inputs: { provider: 'provider', folder_id: 'folder-id' } },
  { tool: 'connect_source', command: 'sources connect', inputs: { provider: 'provider' } },
  {
    tool: 'import_folders',
    command: 'import folders',
    inputs: {
      provider: 'provider',
      'folders.folder_id': 'folder-ids',
      'folders.folder_path': '--path',
      'folders.folder_name': '--name',
      'folders.include_subfolders': '--no-subfolders',
      into: '--to',
    },
  },
  {
    tool: 'import_files',
    command: 'import files',
    inputs: { provider: 'provider', 'files.file_id': 'file-ids', 'files.name': '--name', into: '--to' },
  },
  { tool: 'list_imports', command: 'imports', inputs: {} },
  { tool: 'get_import', command: 'imports', chosenBy: 'import-id', inputs: { import_id: 'import-id' } },
  { tool: 'query', command: 'query', inputs: { sql: 'sql' } },
]

const COMMANDS_WITHOUT_A_TOOL: Record<string, string> = {
  login: 'signs this machine in; an MCP server starts already signed in',
  logout: 'signs this machine out',
  use: "chooses the room for later commands; a tool names its room in each call's `room`",
  mcp: 'starts the MCP server the tools are served from',
  version: 'prints the CLI version; the MCP handshake carries it',
  help: 'prints the commands; tools/list is the same for an agent',
}

const INPUTS_WITHOUT_AN_OPTION: Record<string, string> = {
  room: 'a command works in the room `mage use` or MAGE_ROOM_ID chose',
  skip: 'a command reads every page itself',
  limit: 'a command reads every page itself',
}

const OPTIONS_WITHOUT_AN_INPUT: Record<string, string> = {
  'mage --json': 'a tool always answers in JSON',
  'mage --api-url': 'the MCP server takes it when it starts',
  'mage --version': 'the MCP handshake carries the version',
  'rm --force': 'answers a question only a terminal asks; an MCP client asks its own',
  'requests rm --force': 'answers a question only a terminal asks; an MCP client asks its own',
  'rm --yes': 'the name --force had before, kept out of the help for scripts that use it',
  'rm --folder': 'deletes only an empty folder, as delete_folder does without includeDocuments; kept for scripts that use it',
}

function inputsOf(tool: Pick<McpTool, 'inputSchema'>): string[] {
  const { properties = {} } = tool.inputSchema as Schema
  return Object.entries(properties).flatMap(([name, schema]) => {
    const fields = schema.items?.properties
    return fields ? Object.keys(fields).map((field) => `${name}.${field}`) : [name]
  })
}

function runs(command: Command): boolean {
  return Boolean((command as unknown as { _actionHandler: unknown })._actionHandler)
}

function commandsOf(root: Command): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const visit = (command: Command, path: string[]) => {
    if (path.length > 0 && (runs(command) || command.name() === 'help')) {
      found.set(
        path.join(' '),
        new Set([
          ...command.registeredArguments.map((argument) => argument.name()),
          ...command.options.map((option) => option.long ?? option.flags),
        ]),
      )
    }
    const children = path.length === 0 ? command.createHelp().visibleCommands(command) : command.commands
    for (const child of children) visit(child, [...path, child.name()])
  }
  visit(root, [])
  return found
}

function gaps(tools: Pick<McpTool, 'name' | 'inputSchema'>[], root: Command, twins: Twin[] = TWINS): string[] {
  const found: string[] = []
  const commands = commandsOf(root)
  const inputs = new Map(tools.map((tool) => [tool.name, inputsOf(tool)]))

  for (const name of inputs.keys()) {
    if (!twins.some((twin) => twin.tool === name)) {
      found.push(`The tool ${name} has no command. Add one to src/program.ts that does the same, and pair them in TWINS.`)
    }
  }
  for (const name of commands.keys()) {
    if (name in COMMANDS_WITHOUT_A_TOOL || twins.some((twin) => twin.command === name)) continue
    found.push(`\`mage ${name}\` has no tool. Add one that does the same, and pair them in TWINS.`)
  }
  for (const name of Object.keys(COMMANDS_WITHOUT_A_TOOL)) {
    if (!commands.has(name)) found.push(`COMMANDS_WITHOUT_A_TOOL names \`mage ${name}\`, which src/program.ts doesn't have.`)
  }

  for (const twin of twins) {
    const takes = inputs.get(twin.tool)
    const offers = commands.get(twin.command)
    if (!takes) found.push(`TWINS names the tool ${twin.tool}, which buildTools doesn't have.`)
    if (!offers) found.push(`TWINS names \`mage ${twin.command}\`, which src/program.ts doesn't have.`)
    if (!takes || !offers) continue
    for (const input of takes) {
      if (input in twin.inputs || input in INPUTS_WITHOUT_AN_OPTION) continue
      found.push(`The tool ${twin.tool} takes ${input}, and \`mage ${twin.command}\` has no option for it. Add one to src/program.ts.`)
    }
    for (const [input, option] of Object.entries(twin.inputs)) {
      if (!takes.includes(input)) {
        found.push(`\`mage ${twin.command}\` takes ${option}, and the tool ${twin.tool} has no ${input} input. Add it to the tool's schema.`)
      }
      if (!offers.has(option)) {
        found.push(`The tool ${twin.tool} takes ${input}, and \`mage ${twin.command}\` no longer has ${option}. Add it to src/program.ts.`)
      }
    }
  }
  for (const [name, offers] of commands) {
    const paired = twins.filter((twin) => twin.command === name)
    if (paired.length === 0) continue
    const claimed = new Set(paired.flatMap((twin) => [...Object.values(twin.inputs), twin.chosenBy]))
    for (const option of offers) {
      if (claimed.has(option) || `${name} ${option}` in OPTIONS_WITHOUT_AN_INPUT) continue
      const tools = paired.map((twin) => twin.tool).join(' or ')
      found.push(`\`mage ${name}\` takes ${option}, and ${tools} has no input for it. Add it to the tool's schema.`)
    }
  }
  for (const option of root.options) {
    if (!(`mage ${option.long}` in OPTIONS_WITHOUT_AN_INPUT)) {
      found.push(`Every command takes ${option.long}, and no tool has an input for it.`)
    }
  }
  return found
}

const TOOLS = buildTools({})

test('every tool has the command that does the same, with the same inputs, and every command its tool', () => {
  expect(gaps(TOOLS, program)).toEqual([])
})

test('a tool, an input, a command or an option added to one side alone is named with where it is missing', async () => {
  const { Command } = await import('commander')
  const grown = new Command('mage')
  for (const option of program.options) grown.addOption(option)
  for (const command of program.commands) if (command.name() !== 'mkdir') grown.addCommand(command)
  grown.command('mkdir').argument('<folder>').option('--color <color>').action(() => undefined)
  grown.command('archive').action(() => undefined)
  const tools = [
    ...TOOLS.filter((tool) => tool.name !== 'list_people'),
    { name: 'list_people', inputSchema: { type: 'object', properties: { group: { type: 'string' } } } },
    { name: 'rename_folder', inputSchema: { type: 'object', properties: {} } },
  ]

  expect(gaps(tools, grown)).toEqual([
    'The tool rename_folder has no command. Add one to src/program.ts that does the same, and pair them in TWINS.',
    '`mage archive` has no tool. Add one that does the same, and pair them in TWINS.',
    'The tool list_people takes group, and `mage people` has no option for it. Add one to src/program.ts.',
    "`mage mkdir` takes --color, and create_folder has no input for it. Add it to the tool's schema.",
  ])
})

function propertyOf(tool: string, input: string): Schema {
  return (TOOLS.find((t) => t.name === tool)!.inputSchema as Schema).properties![input]!
}

test('`requests edit` takes every status and priority update_request takes', () => {
  const statuses = propertyOf('update_request', 'status').enum!
  const priorities = propertyOf('update_request', 'priority').enum!

  expect(statuses.map(statusFrom)).toEqual(statuses)
  expect(priorities.map(priorityFrom)).toEqual(priorities)
})

const FILLED = {
  id: 'req-1',
  number: { group: 1, row: 2 },
  groupNumber: { group: 3, row: 4 },
  groupName: 'Buyer A',
  title: 'Board Minutes',
  description: 'Every set of minutes since formation',
  category: 'Corporate Matters',
  status: 'received',
  priority: 'critical',
  responseText: 'Attached.',
  fulfilledByDocumentIds: ['doc-1'],
  resolution: 'will_not_produce',
  requestedDay: '2026-12-01',
  dueDate: '2026-12-18',
  receivedDay: '2026-12-10',
  assignedToUserId: 'user-jordan',
  assignedToName: 'Jordan Lee',
}

const SHOWN_AS: Record<string, string> = {
  responseText: 'response',
  fulfilledByDocumentIds: 'documentIds',
  assignedToUserId: 'ownerId',
  assignedToName: 'owner',
}

const realFetch = globalThis.fetch
const realWrite = process.stdout.write.bind(process.stdout)
const envBackup = { ...process.env }
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mage-parity-test-'))
  Object.assign(process.env, {
    MAGE_API_KEY: 'mk_test',
    MAGE_ROOM_ID: 'room-1',
    MAGE_API_URL: 'https://api.example.com',
    XDG_CONFIG_HOME: dir,
  })
})

afterEach(() => {
  globalThis.fetch = realFetch
  process.stdout.write = realWrite
  process.env = { ...envBackup }
  rmSync(dir, { recursive: true, force: true })
})

test('`mage requests --json` carries every field list_requests returns', async () => {
  globalThis.fetch = (async () => Response.json({ requests: [FILLED], total: 1 })) as unknown as typeof fetch
  let printed = ''
  process.stdout.write = ((chunk: string) => Boolean((printed += chunk))) as typeof process.stdout.write

  await requestsCommand({ json: true })
  process.stdout.write = realWrite
  const tools = buildTools({}, () => ({ client: new MageClient('https://api.example.com', 'k'), roomId: 'room-1' }))
  const listed = (await tools.find((tool) => tool.name === 'list_requests')!.handler({})) as {
    requests: Record<string, unknown>[]
  }

  const [item] = JSON.parse(printed) as Record<string, unknown>[]
  const returned = Object.keys(listed.requests[0]!)
  expect(returned.sort()).toEqual(Object.keys(FILLED).sort())
  expect(returned.filter((field) => item![SHOWN_AS[field] ?? field] == null)).toEqual([])
})

test('`requests edit` clears every field update_request clears with null', async () => {
  let sent: Record<string, unknown> = {}
  globalThis.fetch = (async (_url: unknown, init?: { method?: string; body?: unknown }) => {
    if (init?.method !== 'PUT') return Response.json({ requests: [FILLED], total: 1 })
    sent = JSON.parse(String(init.body)) as Record<string, unknown>
    return Response.json(FILLED)
  }) as typeof fetch
  process.stdout.write = (() => true) as typeof process.stdout.write
  const { properties = {} } = TOOLS.find((tool) => tool.name === 'update_request')!.inputSchema as Schema
  const clearable = Object.keys(properties).filter((input) => properties[input]!.type?.includes('null'))

  await requestsEditCommand('1.2', { due: 'none', receivedOn: 'none', owner: 'none', text: '', json: true })

  const { expected: _guard, ...cleared } = sent
  expect(Object.keys(cleared).sort()).toEqual(clearable.sort())
  expect(Object.values(cleared).every((value) => value === null || value === '')).toBe(true)
})

const KEYWORDS = new Set([
  'type', 'description', 'enum', 'pattern', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
  'items', 'properties', 'required', 'examples',
])

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return Number.isInteger(value) ? 'integer' : typeof value
}

function problems(value: unknown, schema: Schema, at: string): string[] {
  const unread = Object.keys(schema).filter((keyword) => !KEYWORDS.has(keyword))
  if (unread.length > 0) return [`${at}: this check doesn't read the schema keyword ${unread.join(', ')}`]
  const types = [schema.type ?? []].flat()
  const type = typeOf(value)
  if (!types.includes(type) && !(type === 'integer' && types.includes('number'))) {
    return [`${at} is ${type}, not ${types.join(' or ')}`]
  }
  const size = typeof value === 'string' || Array.isArray(value) ? value.length : 0
  const least = (Array.isArray(value) ? schema.minItems : schema.minLength) ?? 0
  const most = (Array.isArray(value) ? schema.maxItems : schema.maxLength) ?? Number.POSITIVE_INFINITY
  const found: string[] = []
  if (size < least || size > most) found.push(`${at} is ${size} long`)
  if (schema.enum && !schema.enum.includes(value as string)) found.push(`${at} is none of ${schema.enum.join(', ')}`)
  if (schema.pattern && typeof value === 'string' && !new RegExp(schema.pattern).test(value)) {
    found.push(`${at} doesn't match ${schema.pattern}`)
  }
  if (typeof value === 'number' && (value < (schema.minimum ?? value) || value > (schema.maximum ?? value))) {
    found.push(`${at} is out of range`)
  }
  if (Array.isArray(value)) return [...found, ...value.flatMap((item, i) => problems(item, schema.items!, `${at}[${i}]`))]
  if (type !== 'object') return found
  const fields = value as Record<string, unknown>
  const offered = schema.properties ?? {}
  return [
    ...found,
    ...(schema.required ?? []).filter((name) => !(name in fields)).map((name) => `${at} is missing ${name}`),
    ...Object.entries(fields).flatMap(([name, field]) =>
      offered[name] ? problems(field, offered[name], `${at}.${name}`) : [`${at} has no input ${name}`],
    ),
  ]
}

test('every tool shows example calls it would itself take', () => {
  const found = TOOLS.flatMap((tool) => {
    const schema = tool.inputSchema as Schema
    if (!schema.examples?.length) return [`The tool ${tool.name} shows no example call. Add one to its inputSchema.`]
    return schema.examples.flatMap((call) => problems(call, schema, tool.name))
  })

  expect(found).toEqual([])
})

function helpOf(command: Command): string {
  let text = ''
  command.configureOutput({ writeOut: (chunk) => void (text += chunk) })
  command.outputHelp()
  return text
}

function examplesOf(command: Command): string[] {
  const [, shown = ''] = helpOf(command).split('Examples:\n')
  return shown.split('\n').filter((line) => line.startsWith('  mage ')).map((line) => line.trim())
}

function words(line: string): string[] {
  const typed = line.replace(/ < .*$/, '')
  return [...typed.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(([, double, single, bare]) => double ?? single ?? bare!)
}

function parsed(line: string): { command: Command; problem?: string } {
  const step = (command: Command, before: string[], rest: string[]): { command: Command; problem?: string } => {
    command.exitOverride().configureOutput({ writeErr: () => undefined })
    const { operands: found, unknown } = command.parseOptions(rest)
    const operands = [...before, ...found]
    const child = command.commands.find((each) => each.name() === operands[0])
    if (child) return step(child, operands.slice(1), unknown)
    if (unknown.length > 0) return { command, problem: `has no option ${unknown[0]}` }
    const args = command.registeredArguments
    if (operands.length < args.filter((arg) => arg.required).length) return { command, problem: 'leaves out an argument' }
    if (operands.length > args.length && !args.at(-1)?.variadic) return { command, problem: 'has an argument too many' }
    const wrong = args.find((arg, i) => arg.argChoices && operands[i] && !arg.argChoices.includes(operands[i]!))
    return wrong ? { command, problem: `names no such ${wrong.name()}` } : { command }
  }
  try {
    return step(program, [], words(line).slice(1))
  } catch (err) {
    return { command: program, problem: err instanceof Error ? err.message : String(err) }
  }
}

function dataRoomCommands(): Command[] {
  const within = (command: Command): Command[] => [command, ...command.commands.flatMap(within)]
  return program.commands.filter((command) => command.helpGroup() === 'Data room:').flatMap(within)
}

test('every data room command shows examples of itself in --help, and each runs as written', () => {
  const found = dataRoomCommands().flatMap((command) => {
    const lines = examplesOf(command)
    const runs = lines.map((line) => ({ line, ...parsed(line) }))
    const own = runs.some((run) => run.command === command || command.commands.includes(run.command))
    return [
      ...(own ? [] : [`\`${command.name()}\` shows no example of itself in --help. Add one with examples() in src/program.ts.`]),
      ...runs.filter((run) => run.problem).map((run) => `\`${run.line}\` ${run.problem}.`),
    ]
  })

  expect(dataRoomCommands().length).toBeGreaterThan(20)
  expect(found).toEqual([])
})

test.each([
  ['mage requests edit 2.3 --urgent', 'has no option --urgent'],
  ['mage requests edit', 'leaves out an argument'],
  ['mage sources connect floppy', 'names no such provider'],
  ['mage mkdir A B', 'has an argument too many'],
])('an example like `%s` would be caught', (line, problem) => {
  expect(parsed(line).problem).toBe(problem)
})
