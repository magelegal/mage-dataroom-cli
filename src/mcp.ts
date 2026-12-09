import { createInterface } from 'node:readline'

const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18']
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1]!

/** The standard MCP tool annotations: hints a client uses to decide which
 *  calls it may run without asking the person first. */
export interface McpToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** One callable tool: JSON Schema in, JSON-serializable result out.
 *  A thrown Error becomes an `isError` tool result (not a protocol error). */
export interface McpTool {
  name: string
  title?: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolAnnotations
  handler: (args: Record<string, unknown>) => Promise<unknown>
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: Record<string, unknown>
}

export class McpServer {
  constructor(
    private readonly info: { name: string; version: string },
    private readonly tools: McpTool[],
  ) {}

  async handleLine(line: string): Promise<string | null> {
    const trimmed = line.trim()
    if (!trimmed) return null

    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      return respondError(null, -32700, 'Parse error: message is not valid JSON')
    }

    if (msg.id === undefined || msg.id === null) return null
    if (typeof msg.method !== 'string') {
      return respondError(msg.id, -32600, 'Invalid request: missing method')
    }

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion
        const protocolVersion =
          typeof asked === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(asked)
            ? asked
            : LATEST_PROTOCOL_VERSION
        return respond(msg.id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.info,
        })
      }
      case 'ping':
        return respond(msg.id, {})
      case 'tools/list':
        return respond(msg.id, {
          tools: this.tools.map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema,
            ...(t.annotations ? { annotations: t.annotations } : {}),
          })),
        })
      case 'tools/call': {
        const name = msg.params?.name
        const tool = this.tools.find((t) => t.name === name)
        if (!tool) {
          return respondError(msg.id, -32602, `Unknown tool: ${String(name)}`)
        }
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>
        try {
          const result = await tool.handler(args)
          return respond(msg.id, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return respond(msg.id, {
            content: [{ type: 'text', text: message }],
            isError: true,
          })
        }
      }
      default:
        return respondError(msg.id, -32601, `Method not found: ${msg.method}`)
    }
  }

  serve(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<void> {
    return new Promise((resolve) => {
      const rl = createInterface({ input, terminal: false })
      let inArrivalOrder = Promise.resolve()
      rl.on('line', (line) => {
        inArrivalOrder = inArrivalOrder.then(async () => {
          const response = await this.handleLine(line)
          if (response !== null) output.write(`${response}\n`)
        })
      })
      rl.on('close', () => {
        void inArrivalOrder.then(resolve)
      })
    })
  }
}

function respond(id: number | string, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}

function respondError(id: number | string | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })
}
