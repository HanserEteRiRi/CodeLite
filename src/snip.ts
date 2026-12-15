import type Anthropic from '@anthropic-ai/sdk'

type Message = Anthropic.MessageParam
const readOnly = new Set(['read_file', 'list_files', 'grep_files', 'read_tool_result'])
const warning = /异常|错误|报错|失败|拒绝|取消|权限不足|无权访问|permission denied|access denied|not permitted|\b(?:\w*error\w*|\w*exception|failed|failure|denied|cancelled|canceled|timeout|timed out|traceback|eacces|eperm)\b/i

function isAnswer(message: Message | undefined) {
  if (message?.role !== 'assistant') return false
  const { content } = message
  if (typeof content === 'string') return !!content.trim() && !warning.test(content)
  if (!Array.isArray(content)) return false
  let answer = ''
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') return false
    answer += block.text
  }
  return !!answer.trim() && !warning.test(answer)
}

function safeTurn(messages: readonly Message[], start: number, end: number) {
  const prompt = messages[start]?.content
  if (typeof prompt !== 'string' || !prompt.trim() || warning.test(prompt) || !isAnswer(messages[end - 1])) return false
  const ids = new Set<string>()
  for (let i = start + 1; i < end - 1; i += 2) {
    const request = messages[i]
    const response = messages[i + 1]
    if (request?.role !== 'assistant' || !Array.isArray(request.content) ||
        response?.role !== 'user' || !Array.isArray(response.content)) return false

    const pending = new Set<string>()
    for (const block of request.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && !warning.test(block.text)) continue
      if (block?.type !== 'tool_use' || !readOnly.has(block.name) ||
          typeof block.id !== 'string' || !block.id.trim() || ids.has(block.id) ||
          !block.input || typeof block.input !== 'object' || Array.isArray(block.input)) return false
      ids.add(block.id)
      pending.add(block.id)
    }
    if (!pending.size) return false
    for (const block of response.content) {
      if (block?.type !== 'tool_result' || block.is_error || typeof block.content !== 'string' ||
          warning.test(block.content) || !pending.delete(block.tool_use_id)) return false
    }
    if (pending.size) return false
  }
  return true
}

interface Turn {
  start: number
  end: number
  bytes: number
  safe: boolean
}

function splitTurns(messages: readonly Message[]) {
  const starts: number[] = []
  messages.forEach(({ role, content }, index) => {
    if (role === 'user' && typeof content === 'string') starts.push(index)
  })
  return starts.map((start, index): Turn => {
    const end = starts[index + 1] ?? messages.length
    const json = JSON.stringify(messages.slice(start, end))
    return {
      start, end,
      // 去掉一侧方括号，另一侧按回合之间的逗号计。整段只需补回一个字节。
      bytes: Buffer.byteLength(json) - 1,
      safe: safeTurn(messages, start, end),
    }
  })
}

function tokens(bytes: number) {
  return Math.ceil((bytes + 1) / 3)
}

/** 只选择完整连续的历史回合。危险回合的前后文也必须保留。 */
export function selectSnip(
  messages: readonly Message[],
  protectedFrom: number,
  targetTokens: number,
  afterIndex = 0,
) {
  if (messages.length <= 18) return
  const turns = splitTurns(messages)
  const boundary = Math.min(messages.length - 12, protectedFrom)
  let best: { first: number, last: number, count: number, tokens: number } | undefined
  let first = 1
  let bytes = 0
  for (let i = 1; i < turns.length; i++) {
    const turn = turns[i]!
    if (turn.end > boundary) break
    if (turn.start < afterIndex || !turn.safe || !turns[i - 1]?.safe || !turns[i + 1]?.safe) {
      first = i + 1
      bytes = 0
      continue
    }
    bytes += turn.bytes
    const count = turn.end - turns[first]!.start
    const total = tokens(bytes)
    if (count < 6 || total < 2000) continue
    if (!best || total > best.tokens || (total === best.tokens && count > best.count)) {
      best = { first, last: i, count, tokens: total }
    }
  }
  if (!best) return

  const start = turns[best.first]!.start
  bytes = 0
  for (let i = best.first; i <= best.last; i++) {
    const turn = turns[i]!
    bytes += turn.bytes
    const count = turn.end - start
    const total = tokens(bytes)
    if (i === best.last || (count >= 6 && total >= Math.max(2000, targetTokens))) {
      return { start, count, tokens: total }
    }
  }
}
