import type Anthropic from '@anthropic-ai/sdk'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { microcompact } from '../src/microcompact.ts'

const allowed = new Set(['read_file'])
const long = '工具输出🍊'.repeat(100)
const recent = ['C', 'D', 'E'].map(id => ({ id }))

interface Call {
  id: string
  name?: string
  resultId?: string
  content?: Anthropic.ToolResultBlockParam['content']
  error?: boolean
}

function batch(...calls: Call[]): Anthropic.MessageParam[] {
  return [
    { role: 'assistant', content: [
      { type: 'thinking', thinking: '检查文件', signature: 'signed-block' },
      ...calls.map(({ id, name = 'read_file' }): Anthropic.ToolUseBlockParam =>
        ({ type: 'tool_use', id, name, input: { path: id } })),
    ] },
    { role: 'user', content: calls.map(({ id, resultId, content, error }): Anthropic.ToolResultBlockParam => ({
      type: 'tool_result', tool_use_id: resultId ?? id, content: content ?? id + long,
      ...(error ? { is_error: true } : {}),
    })) },
  ]
}

function resultAt(messages: Anthropic.MessageParam[], index: number) {
  const blocks = messages[1]?.content
  assert.ok(Array.isArray(blocks))
  const block = blocks[index]
  assert.ok(block?.type === 'tool_result' && typeof block.content === 'string')
  return block.content
}

await test('只省略最早两条成功读取，保留最近三条、编辑、调用顺序和签名', () => {
  const ref = '470fce1c-e6f7-4451-a3c9-7f0c87d6cbe7'
  const preview = JSON.stringify({ ref, bytes: 30000, preview: long, nextOffset: 500, tool: 'read_tool_result' })
  const input = batch({ id: 'A' }, { id: 'B', content: preview }, ...recent, { id: 'F', name: 'edit_file' })
  const original = structuredClone(input)
  const { messages, count, savedBytes } = microcompact(input, allowed, input.length)
  assert.deepEqual(input, original)
  assert.equal(count, 2)
  const first = resultAt(messages, 0)
  const second = resultAt(messages, 1)
  assert.match(first, /已省略/)
  assert.match(second, /已省略/)
  assert.partialDeepStrictEqual(JSON.parse(second), { tool: 'read_tool_result', ref, nextOffset: 0 })
  assert.ok(!second.includes(long))
  assert.deepEqual(messages, batch(
    { id: 'A', content: first }, { id: 'B', content: second }, ...recent, { id: 'F', name: 'edit_file' },
  ))
  assert.ok(savedBytes > 0)
  assert.equal(savedBytes, Buffer.byteLength(JSON.stringify(input)) - Buffer.byteLength(JSON.stringify(messages)))
  assert.deepEqual(microcompact(messages, allowed, messages.length), { messages, count: 0, savedBytes: 0 })
})

await test('整批结果首次发给模型时，即使超过三条也不省略', () => {
  const messages = batch({ id: 'A' }, { id: 'B' }, ...recent)
  assert.deepEqual(microcompact(messages, allowed, 1), { messages, count: 0, savedBytes: 0 })
})

await test('拒绝、失败、结构化内容和短结果保留原样，重复 ID 只匹配相邻工具批次', () => {
  const messages = [
    ...batch({ id: 'A', name: 'edit_file' }),
    ...batch({ id: 'B', resultId: 'A' }),
    ...batch({ id: 'A' }),
    ...batch(
      { id: 'denied', error: true, content: '已拒绝' + long },
      { id: 'failed', error: true, content: '执行失败' + long },
      { id: 'blocks', content: [{ type: 'text', text: long }] },
      { id: 'short', content: '好' },
      ...recent,
    ),
  ]
  const compacted = microcompact(messages, allowed, messages.length)
  assert.equal(compacted.count, 1)
  assert.deepEqual(compacted.messages.slice(0, 4), messages.slice(0, 4))
  assert.match(resultAt(compacted.messages.slice(4), 0), /已省略/)
  assert.deepEqual(compacted.messages.slice(6), messages.slice(6))
})
