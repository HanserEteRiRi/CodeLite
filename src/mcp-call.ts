import type { McpTool } from './mcp-discovery.ts'
import { boundedJson, compileMcpSchema } from './mcp-schema.ts'

interface CallOptions {
  tools: readonly McpTool[]
  name: string
  input: Record<string, unknown>
  approve: () => Promise<boolean>
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>
}

export class McpCallError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseResult(value: unknown, validate?: (output: unknown) => boolean) {
  const invalid = new McpCallError('MCP 工具返回格式无效。')
  if (!record(value) || !Array.isArray(value.content) ||
      (value.isError !== undefined && typeof value.isError !== 'boolean')) throw invalid
  if (value.isError) throw new McpCallError('MCP 工具报告执行失败。')
  const structured = value.structuredContent
  if (structured !== undefined && !record(structured)) throw invalid
  if (validate ? !validate(structured) : structured !== undefined && !boundedJson(structured)) {
    throw new McpCallError('MCP 工具的结构化结果无效或不符合输出定义。')
  }

  const text: string[] = []
  let omitted = 0
  for (const item of value.content) {
    if (!record(item)) throw invalid
    if (item.type === 'text' && typeof item.text === 'string') text.push(item.text)
    else if (item.type === 'image' || item.type === 'audio' || item.type === 'resource' || item.type === 'resource_link') omitted++
    else throw invalid
  }
  return { text, structured, omitted }
}

/** 仅按本次发现的目录调用一次，响应异常也不重放可能产生副作用的请求。 */
export async function callMcpTool({ tools, name, input, approve, request }: CallOptions) {
  const tool = tools.find(item => item.name === name)
  if (!tool) throw new McpCallError('该服务未声明指定的工具。')
  let validateInput: (value: unknown) => boolean
  let validateOutput: ((value: unknown) => boolean) | undefined
  try {
    validateInput = compileMcpSchema(tool.inputSchema)
    if (tool.outputSchema) validateOutput = compileMcpSchema(tool.outputSchema)
  } catch {
    throw new McpCallError('工具参数或输出定义无效，或包含暂不支持的 JSON Schema 规则。')
  }
  if (!validateInput(input)) throw new McpCallError('参数不符合工具的输入定义，未调用工具。')
  if (!await approve()) return
  const response = await request('tools/call', { name, arguments: input })
  return parseResult(response, validateOutput)
}

export function displayJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

interface McpContent {
  text: string[]
  structured?: Record<string, unknown> | undefined
  omitted: number
}

export function formatMcpResult(result: McpContent, privateValues: string[]): string {
  const lines = result.text.map(text => '文本  ' + displayJson(text))
  if (result.structured) lines.push('结构化结果  ' + displayJson(result.structured))
  if (result.omitted) lines.push(`已省略 ${result.omitted} 个非文本内容块。`)
  return redactMcpOutput(lines.join('\n'), privateValues) || '操作成功，无返回内容。'
}

export function redactMcpOutput(output: string, privateValues: string[]): string {
  // 先隐藏映射值，再截断，避免在预览边界暴露一部分内容。
  for (const value of privateValues) output = output.replaceAll(displayJson(value).slice(1, -1), '…')
  return output
}
