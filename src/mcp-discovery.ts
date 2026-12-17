import pkg from '../package.json' with { type: 'json' }
import { mcpToolName } from './mcp-config.ts'

interface Rpc {
  request(method: string, params: Record<string, unknown>): Promise<unknown>
  notify(method: string): void | Promise<void>
}

export interface McpTool {
  name: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  description?: string
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
export class DiscoveryError extends Error {}

export function supportedProtocol(value: unknown): value is string {
  return typeof value === 'string' && versions.includes(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTool(value: unknown): McpTool {
  if (!record(value) || typeof value.name !== 'string' || !mcpToolName.test(value.name) ||
      !record(value.inputSchema) || value.inputSchema.type !== 'object' ||
      (value.description !== undefined && typeof value.description !== 'string')) {
    throw new DiscoveryError('MCP 工具定义无效。')
  }
  const tool: McpTool = { name: value.name, inputSchema: value.inputSchema }
  if (value.outputSchema !== undefined) {
    if (!record(value.outputSchema) || value.outputSchema.type !== 'object') throw new DiscoveryError('MCP 输出定义无效。')
    tool.outputSchema = value.outputSchema
  }
  if (typeof value.description === 'string') tool.description = value.description
  return tool
}

export async function discoverMcpTools(rpc: Rpc) {
  const hello = await rpc.request('initialize', {
    protocolVersion: versions[0], capabilities: {}, clientInfo: { name: pkg.name, version: pkg.version },
  })
  if (!record(hello) || !record(hello.serverInfo) || typeof hello.serverInfo.name !== 'string' ||
      typeof hello.serverInfo.version !== 'string' || !record(hello.capabilities) ||
      (hello.capabilities.tools !== undefined && !record(hello.capabilities.tools))) {
    throw new DiscoveryError('MCP 初始化响应无效。')
  }
  const { protocolVersion, capabilities } = hello
  if (!supportedProtocol(protocolVersion)) {
    throw new DiscoveryError('MCP 服务返回了不支持的协议版本。')
  }
  await rpc.notify('notifications/initialized')
  const tools: McpTool[] = []
  if (!capabilities.tools) return { protocolVersion, tools }

  const names = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 16; page++) {
    const response = await rpc.request('tools/list', cursor === undefined ? {} : { cursor })
    if (!record(response) || !Array.isArray(response.tools)) throw new DiscoveryError('MCP 工具列表无效。')
    for (const item of response.tools) {
      const tool = parseTool(item)
      if (names.has(tool.name)) throw new DiscoveryError('MCP 工具名称重复。')
      if (tools.length >= 512) throw new DiscoveryError('MCP 工具数量超过 512 项。')
      tools.push(tool)
      names.add(tool.name)
    }
    const next = response.nextCursor
    if (next === undefined) return { protocolVersion, tools }
    if (typeof next !== 'string' || cursors.has(next)) throw new DiscoveryError('MCP 分页游标无效或重复。')
    cursor = next
    cursors.add(cursor)
  }
  throw new DiscoveryError('MCP 工具列表超过 16 页。')
}
