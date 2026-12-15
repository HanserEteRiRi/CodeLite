import type Anthropic from '@anthropic-ai/sdk'

const omitted = '[工具结果已省略]'

function placeholder(content: string) {
  if (content.startsWith('{')) {
    try {
      const data: unknown = JSON.parse(content)
      if (data && typeof data === 'object' && 'tool' in data && data.tool === 'read_tool_result' &&
          'ref' in data && typeof data.ref === 'string' && data.ref) {
        return JSON.stringify({ tool: data.tool, ref: data.ref, preview: omitted, nextOffset: 0 })
      }
    } catch {
      // 普通文本也可能以左花括号开头。
    }
  }
  return omitted
}

/** 从最近的结果倒序扫描。只在紧邻的请求批次中匹配 ID，避免跨回合串用。 */
export function microcompact(
  messages: Anthropic.MessageParam[],
  compactableTools: ReadonlySet<string>,
  seenCount: number,
) {
  const projected = messages.slice()
  let recent = 0
  let count = 0
  let savedBytes = 0
  for (let i = messages.length - 1; i > 0; i--) {
    const request = messages[i - 1]
    const result = messages[i]
    if (request?.role !== 'assistant' || !Array.isArray(request.content) ||
        result?.role !== 'user' || !Array.isArray(result.content)) continue
    const ids = new Set<string>()
    for (const block of request.content) {
      if (block.type === 'tool_use' && compactableTools.has(block.name)) ids.add(block.id)
    }
    const blocks = result.content.slice()
    let changed = false
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j]
      if (block?.type !== 'tool_result' || block.is_error || typeof block.content !== 'string' ||
          !ids.has(block.tool_use_id)) continue
      recent++
      if (recent <= 3 || i >= seenCount) continue
      const content = placeholder(block.content)
      const saved = Buffer.byteLength(JSON.stringify(block.content)) - Buffer.byteLength(JSON.stringify(content))
      if (saved <= 0) continue
      blocks[j] = { ...block, content }
      changed = true
      count++
      savedBytes += saved
    }
    if (changed) projected[i] = { ...result, content: blocks }
  }
  return { messages: projected, count, savedBytes }
}
