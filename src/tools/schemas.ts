import { CliError } from '../context'
import type { McpToolAnnotations } from '../mcp'
import shared from '../tool-schemas.json'

type JsonSchema = Record<string, unknown> & {
  properties?: Record<string, Record<string, unknown>>
  required?: string[]
}

interface SharedTool {
  title: string
  inputSchema: JsonSchema
  annotations: McpToolAnnotations
}

/** The title, input schema and annotations of every tool Mage's remote MCP server also serves, under the same name. */
export const SHARED_TOOLS = shared as Record<string, SharedTool>

export const ROOM_INPUT_DESCRIPTION =
  "The room's id. Without it, the room already chosen on this computer is used."

export const NO_ROOM_GIVEN = 'No deal is in use. Pass `room`, a deal id from list_rooms.'

/**
 * The schema the CLI serves for a shared tool: the remote's own, except that
 * `room` may be left out here, for the room this machine has chosen.
 */
export function servedSchema(name: string): JsonSchema {
  return withOptionalRoom(sharedTool(name).inputSchema)
}

/** The title, input schema and annotations the remote server gives a shared tool. */
export function sharedTool(name: string): SharedTool {
  const tool = SHARED_TOOLS[name]
  if (!tool) throw new Error(`No shared schema for ${name}`)
  return tool
}

export function withOptionalRoom(schema: JsonSchema): JsonSchema {
  const room = schema.properties?.room
  if (!room) return schema
  const required = (schema.required ?? []).filter((field) => field !== 'room')
  const { required: _dropped, ...rest } = schema
  return {
    ...rest,
    properties: { ...schema.properties, room: { ...room, description: ROOM_INPUT_DESCRIPTION } },
    ...(required.length > 0 ? { required } : {}),
  }
}

/** Whether a shared tool's input takes null, which clears the field it names. */
export function canBeNull(name: string, input: string): boolean {
  return [SHARED_TOOLS[name]?.inputSchema.properties?.[input]?.type].flat().includes('null')
}

/** Refuse a call missing an input its schema requires, naming it. */
export function requireInputs(name: string, args: Record<string, unknown>): void {
  for (const field of servedSchema(name).required ?? []) {
    const value = args[field]
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      throw new CliError(`Pass \`${field}\`.`)
    }
  }
}

/** The room a call names, else the room this machine has chosen. */
export function roomOf(args: Record<string, unknown>, chosen: string | undefined): string {
  const room = typeof args.room === 'string' && args.room.trim() ? args.room.trim() : chosen
  if (!room) throw new CliError(NO_ROOM_GIVEN)
  return room
}
