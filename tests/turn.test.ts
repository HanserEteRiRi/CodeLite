import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replayTurn, type TurnEvent } from '../src/core/turn.ts'

const start: TurnEvent = { type: 'user.message', turnId: 't1', text: '检查两个文件' }

function request(id: string): TurnEvent {
  return {
    type: 'tool.requested',
    turnId: 't1',
    call: { id, name: 'read_file', input: { path: id + '.txt' } },
  }
}

function result(callId: string, status: 'success' | 'error'): TurnEvent {
  return { type: 'tool.result', turnId: 't1', callId, status, output: callId }
}

await test('无需工具时，进度不会结束回合，最终答复会结束回合', () => {
  const events: TurnEvent[] = [
    { type: 'user.message', turnId: 't1', text: '你好' },
    { type: 'assistant.progress', turnId: 't1', text: '正在回复' },
  ]
  assert.equal(replayTurn(events).status, 'incomplete')
  events.push({ type: 'assistant.final', turnId: 't1', text: '你好！' })
  const turn = replayTurn(events)
  assert.equal(turn.turnId, 't1')
  assert.equal(turn.status, 'completed')
  assert.equal(turn.answer, '你好！')
  assert.deepEqual(turn.tools, [])
  assert.throws(() => replayTurn([...events, request('A')]), /已经结束/)
})

await test('同名工具的结果按调用 ID 匹配，回放保持请求顺序和消息来源', () => {
  const events: TurnEvent[] = [
    start,
    { type: 'assistant.progress', turnId: 't1', text: '正在读取' },
    request('A'), request('B'),
    result('B', 'error'), result('A', 'success'),
    { type: 'assistant.final', turnId: 't1', text: '第二个文件读取失败' },
  ]
  const turn = replayTurn(events)
  assert.equal(turn.status, 'completed')
  assert.equal(turn.answer, '第二个文件读取失败')
  assert.equal(turn.userMessage, '检查两个文件')
  assert.deepEqual(turn.progress, ['正在读取'])
  assert.deepEqual(turn.tools.map(t => [t.call.id, t.status, t.output]), [
    ['A', 'success', 'A'],
    ['B', 'error', 'B'],
  ])
})

await test('中断后未收到结果的调用保持未知，不能据此宣告完成', () => {
  const partial = [start, request('A')]
  const turn = replayTurn(partial)
  assert.equal(turn.status, 'incomplete')
  assert.equal(turn.tools[0]?.status, 'unresolved')
  assert.throws(() => replayTurn([
    ...partial, { type: 'assistant.final', turnId: 't1', text: '完成' },
  ]), /未收到结果/)
  assert.throws(() => replayTurn([
    ...partial, { type: 'assistant.question', turnId: 't1', text: '继续吗？' },
  ]), /未收到结果/)
})

await test('等待回答时保留被拒绝和已取消的调用，拦截后续操作', () => {
  const events: TurnEvent[] = [
    start, request('A'), request('B'),
    { type: 'tool.result', turnId: 't1', callId: 'A', status: 'denied', output: '未获批准' },
    { type: 'tool.result', turnId: 't1', callId: 'B', status: 'cancelled', output: '未执行' },
    { type: 'assistant.question', turnId: 't1', text: '改用哪个文件？' },
  ]
  const turn = replayTurn(events)
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.question, '改用哪个文件？')
  assert.deepEqual(turn.tools.map(t => t.status), ['denied', 'cancelled'])
  assert.throws(() => replayTurn([...events, request('C')]), /已经结束/)
})

await test('回合失败或取消不会推断出未确认工具的执行结果', () => {
  for (const status of ['failed', 'cancelled'] as const) {
    const turn = replayTurn([
      start, request('A'), { type: 'turn.stopped', turnId: 't1', status, reason: '中断' },
    ])
    assert.equal(turn.status, status)
    assert.equal(turn.reason, '中断')
    assert.equal(turn.tools[0]?.status, 'unresolved')
  }
})

await test('拒绝错误的事件归属、重复调用和重复结果', () => {
  assert.throws(() => replayTurn([]), /用户消息/)
  assert.throws(() => replayTurn([request('A')]), /用户消息/)
  assert.throws(() => replayTurn([{ ...start, turnId: ' ' }]), /回合 ID 不能为空/)
  assert.throws(() => replayTurn([start, request('')]), /调用 ID 不能为空/)
  assert.throws(() => replayTurn([start, start]), /重复的用户消息/)
  assert.throws(() => replayTurn([start, { ...request('A'), turnId: 't2' }]), /不同回合/)
  assert.throws(() => replayTurn([start, request('A'), request('A')]), /重复的调用/)
  assert.throws(() => replayTurn([start, result('A', 'success')]), /未知的调用/)
  assert.throws(() => replayTurn([
    start, request('A'), result('A', 'error'), result('A', 'success'),
  ]), /重复的结果/)
})
