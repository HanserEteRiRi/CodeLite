import type Anthropic from '@anthropic-ai/sdk'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectSnip } from '../src/snip.ts'

type Message = Anthropic.MessageParam

function turns(count: number, size = 800): Message[] {
  return Array.from({ length: count }, (): Message[] => [
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '答'.repeat(size) },
  ]).flat()
}

function tool(name: string, error = false, resultId = 'A'): Message[] {
  return [
    { role: 'user', content: '工具请求' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'A', name, input: {} }] },
    { role: 'user', content: [{
      type: 'tool_result', tool_use_id: resultId, content: '结果'.repeat(600), is_error: error,
    }] },
    { role: 'assistant', content: '完成' },
  ]
}

const first = turns(1)
const tail = turns(6, 1)
const all = Number.MAX_SAFE_INTEGER

function check(messages: Message[], start: number, count: number, target = all, end = messages.length, after = 0) {
  const original = structuredClone(messages)
  const selected = selectSnip(messages, end, target, after)
  assert.deepEqual(messages, original)
  assert.ok(selected)
  assert.equal(selected.start, start)
  assert.equal(selected.count, count)
  assert.equal(selected.tokens, Math.ceil(Buffer.byteLength(JSON.stringify(messages.slice(start, start + count))) / 3))
}

await test('保留完整首轮与尾部 12 条所在整轮，按目标只取连续完整的只读回合', () => {
  const reads = ['list_files', 'read_file', 'grep_files', 'read_tool_result'].flatMap(name => tool(name))
  const messages = [...tool('read_file'), ...reads, ...tool('grep_files'), ...turns(5)]
  check(messages, 4, 16)
  check(messages, 4, 8, 1)
  check(messages, 4, 12, 3000)
})

await test('前后保护边界落在工具回合内部时，不拆开请求与结果', () => {
  const messages = [...first, ...tool('read_file'), ...turns(3), ...tool('grep_files'), ...turns(3), ...tail]
  check(messages, 6, 6, all, 15, 3)
})

await test('编辑、命令、提问、未知工具、错误及不匹配结果连同相邻回合一起保留', () => {
  const protectedTurns = [
    ...['write_file', 'edit_file', 'patch_file', 'run_command', 'ask_user', 'unknown'].map(name => tool(name)),
    tool('read_file', true), tool('read_file', false, 'B'), tool('read_file').slice(0, 2),
    [{ role: 'user', content: '读取文件' }, { role: 'assistant', content: '用户已拒绝' }] satisfies Message[],
  ]
  for (const unsafe of protectedTurns) {
    const messages = [...first, ...turns(4), ...unsafe, ...turns(4), ...tail]
    check(messages, 2, 6)
  }
})

await test('优先选总量较大的安全段，即使更晚或消息更少', () => {
  const messages = [...first, ...turns(5), ...tool('run_command'), ...turns(4, 1500), ...tail]
  check(messages, 18, 6)
})

await test('估算量相同时优先选择消息更多的段，消息数也相同则选择更早的段', () => {
  const shorter = turns(3)
  const longer = turns(4)
  const padding = Buffer.byteLength(JSON.stringify(longer)) - Buffer.byteLength(JSON.stringify(shorter))
  shorter[0] = { role: 'user', content: '问题' + 'a'.repeat(padding) }
  const gap = [...turns(1), ...tool('ask_user'), ...turns(1)]
  check([...first, ...shorter, ...gap, ...longer, ...gap, ...longer, ...tail], 16, 8)
})

await test('短历史、候选不足 6 条或不足 2000 Token 时不截取', () => {
  for (const messages of [
    [...first, ...turns(2, 3000), ...tail],
    [...first, ...turns(3, 1), ...tail],
    [...first, ...turns(2, 3000), ...turns(1), ...tool('edit_file'), ...tail],
  ]) {
    assert.equal(selectSnip(messages, messages.length, all), undefined)
  }
})
