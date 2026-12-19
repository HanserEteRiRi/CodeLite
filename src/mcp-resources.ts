interface Rpc {
  request(method: string, params: Record<string, unknown>): Promise<unknown>
}

export interface McpResource {
  uri: string
  name: string
  description?: string
  mimeType?: string
}

export class McpResourceError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// URL 只用于检查语法。审批、去重和请求始终使用原字符串。
export function validResourceUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192 || !/^[a-z][a-z0-9+.-]*:/i.test(value) ||
      /[\s\p{Cc}\p{Bidi_Control}\p{Cs}`<>"{}|\\^]|%(?![0-9a-f]{2})/iu.test(value) ||
      /^[^:]+:\/\/[^/?#]*@/.test(value)) return false
  const parsed = URL.parse(value)
  return parsed !== null && !parsed.username && !parsed.password
}

function validMimeType(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= 256 &&
    value.trim() !== '' && !/\p{Cc}/u.test(value))
}

function parseResource(value: unknown): McpResource {
  if (!record(value) || !validResourceUri(value.uri) ||
      typeof value.name !== 'string' || value.name.length > 512 || !value.name.trim() ||
      (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 8192)) ||
      !validMimeType(value.mimeType)) {
    throw new McpResourceError('MCP 资源定义无效。')
  }
  const item: McpResource = { uri: value.uri, name: value.name }
  if (value.description !== undefined) item.description = value.description
  if (value.mimeType !== undefined) item.mimeType = value.mimeType
  return item
}

export async function listMcpResources(rpc: Rpc): Promise<McpResource[]> {
  const resources: McpResource[] = []
  const uris = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 16; page++) {
    const response = await rpc.request('resources/list', cursor === undefined ? {} : { cursor })
    if (!record(response) || !Array.isArray(response.resources)) throw new McpResourceError('MCP 资源列表无效。')
    if (resources.length + response.resources.length > 512) throw new McpResourceError('MCP 资源数量超过 512 项。')
    for (const item of response.resources) {
      const resource = parseResource(item)
      if (uris.has(resource.uri)) throw new McpResourceError('MCP 资源 URI 重复。')
      uris.add(resource.uri)
      resources.push(resource)
    }
    const next = response.nextCursor
    if (next === undefined) return resources
    if (typeof next !== 'string' || next.length > 8192 || cursors.has(next)) {
      throw new McpResourceError('MCP 资源分页游标无效或重复。')
    }
    cursors.add(next)
    cursor = next
  }
  throw new McpResourceError('MCP 资源列表超过 16 页。')
}

export async function readMcpResource(rpc: Rpc, uri: string): Promise<{ text: string[], omitted: number }> {
  if (!validResourceUri(uri)) throw new McpResourceError('MCP 资源 URI 无效。')
  const response = await rpc.request('resources/read', { uri })
  const invalid = new McpResourceError('MCP 资源内容无效或 URI 不匹配。')
  if (!record(response) || !Array.isArray(response.contents)) throw invalid
  const text: string[] = []
  let omitted = 0
  for (const item of response.contents) {
    if (!record(item) || item.uri !== uri || !validMimeType(item.mimeType)) throw invalid
    if (typeof item.text === 'string' && !('blob' in item)) text.push(item.text)
    else if (typeof item.blob === 'string' && !('text' in item)) omitted++
    else throw invalid
  }
  return { text, omitted }
}
