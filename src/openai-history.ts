import type Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'node:crypto'
import type OpenAI from 'openai'
import type { ModelTool } from './model-provider.ts'
import type { Blocks } from './model-session.ts'

// MCP 别名最长 128 字符。即使恢复时未加载该工具，也要能重建相同的函数名。
function functionName(name: string) {
  if (name.length <= 64) return name
  const suffix = createHash('sha256').update(name).digest('hex').slice(0, 16)
  return name.slice(0, 46) + '__' + suffix
}

export function openAITools(tools: readonly ModelTool[]): OpenAI.Responses.FunctionTool[] {
  return tools.map(({ name, description, inputSchema }) => ({
    type: 'function', name: functionName(name), description, parameters: inputSchema, strict: false,
  }))
}

export function openAIInput(
  messages: readonly Anthropic.MessageParam[],
  active: ReadonlyMap<Blocks, OpenAI.Responses.ResponseInput>,
): OpenAI.Responses.ResponseInput {
  const input: OpenAI.Responses.ResponseInput = []
  for (const { role, content } of messages) {
    if (role !== 'user' && role !== 'assistant') throw new Error('不支持的历史消息角色')
    if (typeof content === 'string') {
      input.push({ role, content })
      continue
    }
    // 调用 ID 可以跨回合重用。仅当前回合的原始数组引用能取回推理和调用项。
    const native = role === 'assistant' && active.get(content)
    if (native) {
      input.push(...native)
      continue
    }
    for (const block of content) {
      if (block.type === 'text') {
        input.push({ role, content: block.text })
      } else if (role === 'assistant' && block.type === 'tool_use') {
        input.push({
          type: 'function_call', call_id: block.id, name: functionName(block.name),
          arguments: JSON.stringify(block.input),
        })
      } else if (role === 'user' && block.type === 'tool_result' && typeof block.content === 'string') {
        input.push({
          type: 'function_call_output', call_id: block.tool_use_id,
          output: block.is_error ? '工具调用失败或被拒绝\n' + block.content : block.content,
        })
      } else {
        throw new Error('不支持的历史消息块')
      }
    }
  }
  return input
}
