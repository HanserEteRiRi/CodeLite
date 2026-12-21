interface Rpc {
  request(method: string, params: Record<string, unknown>): Promise<unknown>
}

interface PromptArgument {
  name: string
  description?: string
  required?: boolean
}

export interface McpPrompt {
  name: string
  title?: string
  description?: string
  arguments: PromptArgument[]
}

export class McpPromptError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validPromptName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !/[\s\p{Cc}\p{Bidi_Control}\p{Cs}]/u.test(value)
}

function validDescription(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= 8192)
}

function parsePrompt(value: unknown): McpPrompt {
  if (!record(value) || !validPromptName(value.name) || !validDescription(value.description) ||
      (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 512)) ||
      (value.arguments !== undefined && (!Array.isArray(value.arguments) || value.arguments.length > 128))) {
    throw new McpPromptError('MCP 提示词定义无效。')
  }
  const prompt: McpPrompt = { name: value.name, arguments: [] }
  if (value.title !== undefined) prompt.title = value.title
  if (value.description !== undefined) prompt.description = value.description
  const names = new Set<string>()
  for (const item of value.arguments ?? []) {
    if (!record(item) || !validPromptName(item.name) || names.has(item.name) ||
        !validDescription(item.description) || (item.required !== undefined && typeof item.required !== 'boolean')) {
      throw new McpPromptError('MCP 提示词参数定义无效或重复。')
    }
    names.add(item.name)
    const arg: PromptArgument = { name: item.name }
    if (item.description !== undefined) arg.description = item.description
    if (item.required !== undefined) arg.required = item.required
    prompt.arguments.push(arg)
  }
  return prompt
}

export async function listMcpPrompts(rpc: Rpc): Promise<McpPrompt[]> {
  const prompts: McpPrompt[] = []
  const names = new Set<string>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < 16; page++) {
    const response = await rpc.request('prompts/list', cursor === undefined ? {} : { cursor })
    if (!record(response) || !Array.isArray(response.prompts)) throw new McpPromptError('MCP 提示词列表无效。')
    if (prompts.length + response.prompts.length > 512) throw new McpPromptError('MCP 提示词数量超过 512 项。')
    for (const item of response.prompts) {
      const prompt = parsePrompt(item)
      if (names.has(prompt.name)) throw new McpPromptError('MCP 提示词名称重复。')
      names.add(prompt.name)
      prompts.push(prompt)
    }
    const next = response.nextCursor
    if (next === undefined) return prompts
    if (typeof next !== 'string' || !next || next.length > 8192 || cursors.has(next)) {
      throw new McpPromptError('MCP 提示词分页游标无效或重复。')
    }
    cursors.add(next)
    cursor = next
  }
  throw new McpPromptError('MCP 提示词列表超过 16 页。')
}

export function validatePromptArguments(prompt: McpPrompt, input: unknown): Record<string, string> {
  if (!record(input)) throw new McpPromptError('MCP 提示词参数必须是对象。')
  const names = new Set(prompt.arguments.map(arg => arg.name))
  const entries: [string, string][] = []
  for (const [name, value] of Object.entries(input)) {
    if (!names.has(name) || typeof value !== 'string') {
      throw new McpPromptError('MCP 提示词参数未声明或值不是字符串。')
    }
    entries.push([name, value])
  }
  // 只复制自有字段，避免 __proto__ 被解释为原型赋值。
  const args = Object.fromEntries(entries)
  if (prompt.arguments.some(arg => arg.required && !Object.hasOwn(args, arg.name))) {
    throw new McpPromptError('缺少 MCP 提示词必填参数。')
  }
  if (Buffer.byteLength(JSON.stringify(args)) > 32 * 1024) {
    throw new McpPromptError('MCP 提示词参数超过 32 KiB。')
  }
  return args
}

function omittedContent(content: Record<string, unknown>): boolean {
  switch (content.type) {
    case 'image':
    case 'audio':
      return typeof content.data === 'string' && typeof content.mimeType === 'string'
    case 'resource_link':
      return typeof content.uri === 'string' && typeof content.name === 'string'
    case 'resource': {
      const resource = content.resource
      return record(resource) && typeof resource.uri === 'string' &&
        ((typeof resource.text === 'string' && !('blob' in resource)) ||
          (typeof resource.blob === 'string' && !('text' in resource)))
    }
    default:
      return false
  }
}

interface PromptMessage {
  role: 'user' | 'assistant'
  text: string
}

export async function getMcpPrompt(rpc: Rpc, prompt: McpPrompt, input: unknown): Promise<{
  messages: PromptMessage[], omitted: number
}> {
  if (!validPromptName(prompt.name)) throw new McpPromptError('MCP 提示词名称无效。')
  const args = validatePromptArguments(prompt, input)
  const response = await rpc.request('prompts/get', { name: prompt.name, arguments: args })
  const invalid = new McpPromptError('MCP 提示词内容无效。')
  if (!record(response) || !Array.isArray(response.messages) || !validDescription(response.description)) throw invalid
  const messages: PromptMessage[] = []
  let omitted = 0
  for (const item of response.messages) {
    if (!record(item) || (item.role !== 'user' && item.role !== 'assistant') || !record(item.content)) throw invalid
    const content = item.content
    if (content.type === 'text' && typeof content.text === 'string') {
      messages.push({ role: item.role, text: content.text })
    } else if (omittedContent(content)) omitted++
    else throw invalid
  }
  return { messages, omitted }
}
