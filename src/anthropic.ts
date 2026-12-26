import type Anthropic from '@anthropic-ai/sdk'
import { createClient, diagnostic, receiveMessage } from './anthropic-client.ts'
import { readTokenUsage } from './core/context.ts'
import type { ModelReply } from './core/model.ts'
import type { ToolCall } from './core/turn.ts'
import type { ModelSession, SessionInput } from './model-provider.ts'
import { createModelSession, type Blocks } from './model-session.ts'

function reply(message: Anthropic.Message, batches: Map<string, Blocks>): ModelReply {
  const calls: ToolCall[] = []
  let text = ''
  for (const block of message.content) {
    if (block.type === 'text') text += block.text
    if (block.type !== 'tool_use') continue
    const { id, name, input } = block
    if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || !name.trim() ||
        !input || typeof input !== 'object' || Array.isArray(input) ||
        batches.has(id) || calls.some(call => call.id === id)) {
      throw new Error('工具调用无效')
    }
    calls.push({ id, name, input: input as Record<string, unknown> })
  }
  if (message.stop_reason === 'tool_use' && calls.length) {
    // 回传整批原始块，保留工具调用前后的文本和供应商签名，不将其写入工具事件。
    for (const call of calls) batches.set(call.id, message.content)
    return { type: 'tools', calls }
  }
  if (message.stop_reason === 'end_turn' && !calls.length && text.trim()) return { type: 'final', text }
  throw new Error('回复未正常结束')
}

export function createAnthropicSession(input: SessionInput, restored?: unknown): ModelSession {
  const client = createClient(input, input.retry)
  const tools = input.tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }))
  return createModelSession({ ...input, tools }, {
    diagnostic,
    async request({ system, messages, maxTokens, signal, turn }) {
      const stream = client.messages.stream({
        model: input.model, system, messages, max_tokens: maxTokens, ...(turn && { tools }),
      }, { signal })
      const message = await receiveMessage(stream, signal, turn?.onText)
      if (!turn && message.content.some(block => block.type !== 'text')) throw new Error('摘要包含非文本内容')
      const result = reply(message, turn?.batches ?? new Map<string, Blocks>())
      return { result, usage: readTokenUsage(message.usage), final: message.content }
    },
  }, restored)
}
