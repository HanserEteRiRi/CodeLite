import type Anthropic from '@anthropic-ai/sdk'

type Message = Anthropic.MessageParam
const label = '历史摘要'
const keepRecent = 6

function startsTurn(message: Message | undefined) {
  return message?.role === 'user' && typeof message.content === 'string' && !!message.content.trim()
}

function excerpt(text: string) {
  let end = 0
  for (let i = 0; i < 500 && end < text.length; i++) {
    end += text.codePointAt(end)! > 0xffff ? 2 : 1
  }
  return text.slice(0, end)
}

// 摘要和会话存档共享回合校验，只保留可见文本和配对的工具数据。
export function projectHistory(messages: readonly Message[], end: number, mode: 'summary' | 'checkpoint') {
  const source: Message[] = []
  const ids = new Set<string>()
  const pending = new Set<string>()
  let next: 'prompt' | 'assistant' | 'results' = 'prompt'
  for (const message of messages.slice(0, end)) {
    if (!message) return
    const { role, content } = message
    if (next === 'prompt') {
      if (role !== 'user' || typeof content !== 'string' || !content.trim()) return
      source.push({ role, content })
      ids.clear()
      next = 'assistant'
      continue
    }
    if (next === 'results') {
      if (role !== 'user' || !Array.isArray(content)) return
      const results: Anthropic.ToolResultBlockParam[] = []
      for (const block of content) {
        if (block?.type !== 'tool_result' || !pending.delete(block.tool_use_id) ||
            typeof block.content !== 'string' ||
            (block.is_error !== undefined && typeof block.is_error !== 'boolean')) return
        results.push({
          type: block.type, tool_use_id: block.tool_use_id,
          is_error: block.is_error ?? false, content: mode === 'summary' ? excerpt(block.content) : block.content,
        })
      }
      if (pending.size) return
      source.push({ role, content: results })
      next = 'assistant'
      continue
    }

    if (role !== 'assistant') return
    if (typeof content === 'string') {
      if (!content.trim()) return
      source.push({ role, content })
      next = 'prompt'
      continue
    }
    if (!Array.isArray(content)) return
    const blocks: Anthropic.ContentBlockParam[] = []
    for (const block of content) {
      if (!block || block.type === 'tool_result') return
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        blocks.push({ type: block.type, text: block.text })
      }
      if (block.type !== 'tool_use') continue
      const { id, name, input } = block
      if (typeof id !== 'string' || !id.trim() || ids.has(id) || typeof name !== 'string' || !name.trim() ||
          !input || typeof input !== 'object' || Array.isArray(input)) return
      ids.add(id)
      pending.add(id)
      blocks.push({ type: block.type, id, name, input: mode === 'summary' ? excerpt(JSON.stringify(input)) : input })
    }
    if (!blocks.length) return
    source.push({ role, content: blocks })
    next = pending.size ? 'results' : 'prompt'
  }
  if (next === 'prompt') return source
}

export function planSummary(messages: readonly Message[], seenCount: number) {
  if (!Number.isSafeInteger(seenCount)) return
  let end = Math.min(seenCount, messages.length - keepRecent)
  while (end >= 2 && !startsTurn(messages[end])) end--
  if (end < 2) return
  const previous = messages[1]?.content
  if (end === 2 && typeof previous === 'string' && previous.startsWith(label)) return
  const source = projectHistory(messages, end, 'summary')
  if (source) return { end, source: JSON.stringify(source) }
}

function summaryText(text: string) {
  const trimmed = text.trim()
  const wrapped = /^<summary>([\s\S]*)<\/summary>$/.exec(trimmed)
  const body = (wrapped?.[1] ?? trimmed).trim()
  if (!body || !body.isWellFormed() || body.includes('\0')) return
  if (/<\s*\/?\s*(?:summary|draft|thinking|think|analysis|reasoning|scratchpad)\b/i.test(body)) return
  return body
}

export function applySummary(messages: readonly Message[], end: number, text: string): Message[] | undefined {
  if (!Number.isSafeInteger(end) || end < 2 || end > messages.length - keepRecent || !startsTurn(messages[end])) return
  const body = summaryText(text)
  if (!body || !projectHistory(messages, end, 'summary')) return
  const summary: Message = { role: 'assistant', content: label + '\n' + body }
  // 首条任务与尾部不变，比较被替换的部分即可。
  const bytes = (value: object) => Buffer.byteLength(JSON.stringify(value))
  if (bytes([summary]) >= bytes(messages.slice(1, end))) return
  return [messages[0]!, summary, ...messages.slice(end)]
}
