import type Anthropic from '@anthropic-ai/sdk'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applySummary, planSummary, projectHistory } from '../src/summary.ts'

type Message = Anthropic.MessageParam

function pair(question: string, answer: string): Message[] {
  return [{ role: 'user', content: question }, { role: 'assistant', content: answer }]
}

const first = pair('最初任务', '原始答复'.repeat(500))
const tail = [...pair('近期甲', '答甲'), ...pair('近期乙', '答乙'), ...pair('近期丙', '答丙')]
const excerpt = '甲'.repeat(499) + '🍊'
const input = { text: '🍊'.repeat(510) + '参数尾部' }
const batch: Message[] = [
  { role: 'user', content: '检查两个文件' },
  { role: 'assistant', content: [
    { type: 'thinking', thinking: '隐藏思考', signature: '隐藏签名' },
    { type: 'redacted_thinking', data: '隐藏数据' },
    { type: 'text', text: '正在检查' },
    { type: 'tool_use', id: 'A', name: 'read_file', input },
    { type: 'tool_use', id: 'B', name: 'read_file', input: { path: 'b.txt' } },
  ] },
  { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'A', content: excerpt + '结果尾部' },
    { type: 'tool_result', tool_use_id: 'B', content: '读取失败', is_error: true },
  ] },
  { role: 'assistant', content: '仅第一个文件成功' },
]

await test('摘要材料保留角色、工具配对和错误状态，按码点截短，排除思考和签名', () => {
  const messages = [...first, ...batch, ...tail]
  const original = structuredClone(messages)
  const plan = planSummary(messages, messages.length)
  assert.ok(plan)
  assert.equal(plan.end, 6)
  assert.doesNotMatch(plan.source, /隐藏|thinking|signature|参数尾部|结果尾部|近期/)
  assert.deepEqual(JSON.parse(plan.source), [
    ...first, batch[0],
    { role: 'assistant', content: [
      { type: 'text', text: '正在检查' },
      { type: 'tool_use', id: 'A', name: 'read_file', input: [...JSON.stringify(input)].slice(0, 500).join('') },
      { type: 'tool_use', id: 'B', name: 'read_file', input: '{"path":"b.txt"}' },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'A', content: excerpt, is_error: false },
      { type: 'tool_result', tool_use_id: 'B', content: '读取失败', is_error: true },
    ] },
    batch[3],
  ])
  assert.deepEqual(messages, original)
})

await test('检查点保留工具参数和结果全文，过滤隐藏块并拒绝不完整配对', () => {
  const saved = projectHistory(batch, batch.length, 'checkpoint')
  assert.ok(saved)
  assert.match(JSON.stringify(saved), /参数尾部.*结果尾部/)
  assert.partialDeepStrictEqual(saved[2]?.content, [
    { type: 'tool_result', tool_use_id: 'B', content: '读取失败', is_error: true },
  ])
  assert.doesNotMatch(JSON.stringify(saved), /隐藏|thinking|signature/)
  assert.equal(projectHistory(batch, 2, 'checkpoint'), undefined)
  assert.equal(projectHistory(batch.toSpliced(2, 1), 3, 'checkpoint'), undefined)
})

await test('已发送边界或尾部六条落在工具回合中时保留整轮', () => {
  const messages = [...first, ...batch, ...tail]
  for (const seenCount of [2, 3, 4, 5]) {
    assert.equal(planSummary(messages, seenCount)?.end, 2)
  }
  const shorter = messages.slice(0, -2)
  assert.equal(planSummary(shorter, shorter.length)?.end, 2)
  assert.equal(planSummary(messages, 1), undefined)
  assert.equal(planSummary([...batch, ...tail.slice(2)], 8), undefined)
})

await test('缺失、重复和不匹配的工具结果不能进入摘要', () => {
  for (const ids of [['A'], ['A', 'A'], ['A', 'C']]) {
    const messages = [...batch, ...tail]
    messages[2] = {
      role: 'user',
      content: ids.map(tool_use_id => ({ type: 'tool_result', tool_use_id, content: '结果' })),
    }
    assert.equal(planSummary(messages, messages.length), undefined)
    assert.equal(applySummary(messages, 4, '归纳'), undefined)
  }
})

await test('保留最初任务和完整尾部，再次摘要替换旧摘要，不叠加历史标记', () => {
  const messages = [...first, ...batch, ...tail]
  const original = structuredClone(messages)
  const compact = applySummary(messages, 6, '  <summary>第一次归纳</summary>  ')
  assert.ok(compact)
  assert.deepEqual(messages, original)
  assert.deepEqual(compact[0], first[0])
  assert.deepEqual(compact.slice(2), tail)
  assert.equal(compact[1]?.role, 'assistant')
  const text = compact[1]?.content
  assert.ok(typeof text === 'string' && text.startsWith('历史摘要') && text.includes('第一次归纳'))
  assert.doesNotMatch(text, /<summary>/)
  assert.equal(planSummary(compact, compact.length), undefined)
  const extended = [...compact, ...tail]
  const plan = planSummary(extended, extended.length)
  assert.ok(plan)
  const next = applySummary(extended, plan.end, '第二次归纳')
  assert.ok(next)
  assert.deepEqual(next[0], first[0])
  assert.deepEqual(next.slice(2), tail)
  assert.doesNotMatch(JSON.stringify(next), /第一次归纳/)
  assert.match(JSON.stringify(next), /第二次归纳/)
})

await test('空白、草稿、格式错误或没有节省空间的摘要均不应用', () => {
  const messages = [...first, ...tail]
  for (const text of [
    '  ', '<summary> </summary>', '<draft>草稿</draft>', '<thinking>推理</thinking>',
    '<summary>未闭合', '<summary>甲</summary><summary>乙</summary>', '含\0空字符',
    '冗长'.repeat(3000),
  ]) assert.equal(applySummary(messages, 2, text), undefined)
})
