import type { ModelMessage } from './model.ts'
import type { TurnEvent } from './turn.ts'

const itemLimit = 24000
const batchLimit = 60000
const previewLimit = 2000

type Save = (output: string) => Promise<string>

function preview(output: string, bytes: number, ref: string | null, limit: number) {
  const characters: string[] = []
  for (const character of output) {
    if (characters.length === previewLimit) break
    characters.push(character)
  }
  // 元数据、引号和换行的 JSON 转义也占预算。按码点缩短，避免切断代理对。
  function encode(length: number) {
    return JSON.stringify({
      ref, bytes, preview: characters.slice(0, length).join(''),
      nextOffset: ref ? length : null,
      ...(ref ? { tool: 'read_tool_result' } : { error: '完整结果暂存失败，仅提供预览' }),
    })
  }
  const full = encode(characters.length)
  if (Buffer.byteLength(full) <= limit) return full
  let low = 0
  let high = characters.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(encode(middle)) <= limit) low = middle
    else high = middle - 1
  }
  return encode(low)
}

/** 仅限制同一批工具结果正文，模型请求的整体 Token 预算另行检查。 */
export async function budgetResults(outputs: readonly string[], save: Save): Promise<string[]> {
  const result = [...outputs]
  const sizes = outputs.map((output, index) => ({ index, output, bytes: Buffer.byteLength(output) }))
  let total = sizes.reduce((sum, item) => sum + item.bytes, 0)
  if (total <= batchLimit && sizes.every(item => item.bytes <= itemLimit)) return result

  const allowance = Math.min(itemLimit, Math.floor(batchLimit / outputs.length))
  for (const { index, output, bytes } of sizes.sort((a, b) => b.bytes - a.bytes)) {
    if (bytes <= itemLimit && total <= batchLimit) break
    let ref: string | null
    try {
      ref = await save(output)
    } catch {
      ref = null
    }
    const replacement = preview(output, bytes, ref, allowance)
    const size = Buffer.byteLength(replacement)
    if (size >= bytes) break
    result[index] = replacement
    total -= bytes - size
  }
  // 极端情况下仅引用本身就已超限，也不能丢失调用或发送超限结果。
  if (total > batchLimit) throw new Error('工具结果引用超出批次预算')
  return result
}

/** 每轮创建一次。模型请求和历史归档共用相同的结果引用，原始事件保持不变。 */
export function createResultProjection(save: Save) {
  const projected = new Map<string, string>()
  return async function project<T extends ModelMessage | TurnEvent>(events: readonly T[]): Promise<T[]> {
    let pending: { callId: string, output: string }[] = []
    async function flush() {
      const outputs = await budgetResults(pending.map(event => event.output), save)
      pending.forEach((event, index) => projected.set(event.callId, outputs[index]!))
      pending = []
    }
    for (const event of events) {
      if (event.type === 'tool.result') {
        if (!projected.has(event.callId)) pending.push(event)
      } else if (pending.length) {
        await flush()
      }
    }
    if (pending.length) await flush()
    return events.map(event => event.type === 'tool.result'
      ? { ...event, output: projected.get(event.callId)! }
      : event)
  }
}
