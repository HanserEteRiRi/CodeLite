import type OpenAI from 'openai'
import type { ToolCall } from './core/turn.ts'
import type { Blocks } from './model-session.ts'

type FunctionItem = OpenAI.Responses.ResponseFunctionToolCall
type StreamEvent = OpenAI.Responses.ResponseStreamEvent

interface Pending {
  item: FunctionItem
  args: string
  sealed: boolean
  done: boolean
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && !!value && !/[\p{Cc}\p{Cf}\s]/u.test(value)
}

function sameCall(a: FunctionItem, b: FunctionItem) {
  return a.id === b.id && a.call_id === b.call_id && a.name === b.name
}

// 只根据最终响应生成可执行调用。途中收到的片段仅用于一致性校验。
export function functionStream() {
  const pending = new Map<number, Pending>()
  const reasoning = new Map<number, OpenAI.Responses.ResponseReasoningItem>()
  function observe(event: StreamEvent) {
    if (event.type === 'response.output_item.done' && event.item.type === 'reasoning') {
      reasoning.set(event.output_index, event.item)
    }
    if (event.type === 'response.output_item.added' && event.item.type === 'function_call') {
      const { item, output_index: index } = event
      if (pending.has(index) || !validId(item.id) || typeof item.arguments !== 'string') throw new Error('调用开始无效')
      pending.set(index, { item, args: item.arguments, sealed: false, done: false })
    }
    if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') {
      const entry = pending.get(event.output_index)
      if (!entry || entry.sealed || entry.done || entry.item.id !== event.item_id) throw new Error('调用片段错位')
      if (event.type === 'response.function_call_arguments.delta') {
        if (typeof event.delta !== 'string') throw new Error('调用片段无效')
        entry.args += event.delta
      } else {
        if (entry.args !== event.arguments) throw new Error('参数片段不一致')
        entry.sealed = true
      }
    }
    if (event.type === 'response.output_item.done' && event.item.type === 'function_call') {
      const { item, output_index: index } = event
      const entry = pending.get(index)
      if (!entry || entry.done || !entry.sealed || !sameCall(entry.item, item) || entry.args !== item.arguments ||
          (item.status && item.status !== 'completed')) throw new Error('调用未完整结束')
      entry.done = true
    }
  }

  function finish(
    output: OpenAI.Responses.ResponseOutputItem[], names: ReadonlyMap<string, string> | undefined,
    allowRefusal: boolean,
  ) {
    const calls: ToolCall[] = []
    const ids = new Set<string>()
    const items = new Set<string>()
    const blocks: Blocks = []
    const native: OpenAI.Responses.ResponseInput = []
    let text = ''
    for (const [index, item] of output.entries()) {
      if (item.type === 'reasoning') {
        const done = reasoning.get(index)
        if (done && done.id !== item.id) throw new Error('推理项错位')
        native.push(done?.encrypted_content ? done : item)
      } else if (item.type === 'function_call') {
        const entry = pending.get(index)
        const name = names?.get(item.name)
        if (!name || !validId(item.call_id) || ids.has(item.call_id) || !validId(item.id) || items.has(item.id) ||
            !entry?.done || !sameCall(entry.item, item) || item.arguments !== entry.args ||
            (item.status !== undefined && item.status !== 'completed') || item.namespace || item.async) {
          throw new Error('函数调用无效')
        }
        const args: unknown = JSON.parse(item.arguments)
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('函数参数无效')
        ids.add(item.call_id)
        items.add(item.id)
        const call = { id: item.call_id, name, input: args as Record<string, unknown> }
        calls.push(call)
        blocks.push({ type: 'tool_use', ...call })
        native.push(item)
      } else if (item.type === 'message' && item.role === 'assistant' && item.status === 'completed' &&
          Array.isArray(item.content)) {
        for (const part of item.content) {
          const value = part.type === 'output_text' ? part.text :
            part.type === 'refusal' && allowRefusal ? part.refusal : undefined
          if (typeof value !== 'string') throw new Error('非文本回复')
          text += value
          if (value.trim()) blocks.push({ type: 'text', text: value })
        }
        native.push(item)
      } else {
        throw new Error('不支持的输出')
      }
    }
    if (calls.length !== pending.size || (!calls.length && !text.trim())) throw new Error('回复不完整')
    return { calls, blocks, native, text }
  }
  return { observe, finish }
}
