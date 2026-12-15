import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMockModel } from '../src/core/mock-model.ts'
import { requestModelStep, type Model, type ModelMessage, type ModelReply } from '../src/core/model.ts'
import { replayTurn, type TurnEvent } from '../src/core/turn.ts'

const turnId = 't1'
const start: TurnEvent = { turnId, type: 'user.message', text: '检查两个文件' }
const a = { id: 'A', name: 'read_file', input: { path: 'a.txt' } }
const b = { id: 'B', name: 'read_file', input: { path: 'b.txt' } }

await test('每步只返回新增事件，模型按实际顺序收到消息和乱序工具结果', async () => {
  const mock = createMockModel([
    { type: 'progress', text: '正在读取' },
    { type: 'tools', calls: [a, b] },
    { type: 'final', text: '只有 A 读取成功' },
  ])
  const history: (readonly ModelMessage[])[] = []
  const model: Model = {
    respond(messages, signal) {
      history.push(messages)
      return mock.respond(messages, signal)
    },
  }
  const events: TurnEvent[] = [start]
  events.push(...await requestModelStep(model, events))
  events.push(...await requestModelStep(model, events))
  events.push({ turnId, type: 'tool.result', callId: 'B', status: 'error', output: '文件不存在' })
  await assert.rejects(requestModelStep(model, events), /未收到结果/)
  events.push({ turnId, type: 'tool.result', callId: 'A', status: 'success', output: '内容' })
  const answer = await requestModelStep(model, events)
  const messages: ModelMessage[] = [
    { type: 'user.message', text: '检查两个文件' },
    { type: 'assistant.progress', text: '正在读取' },
    { type: 'tool.requested', call: a },
    { type: 'tool.requested', call: b },
    { type: 'tool.result', callId: 'B', status: 'error', output: '文件不存在' },
    { type: 'tool.result', callId: 'A', status: 'success', output: '内容' },
  ]
  assert.deepEqual(history, [messages.slice(0, 1), messages.slice(0, 2), messages])
  assert.deepEqual(answer, [{ turnId, type: 'assistant.final', text: '只有 A 读取成功' }])
  assert.equal(replayTurn([...events, ...answer]).status, 'completed')
})

await test('追问后等待用户回答，已结束的回合在请求模型前被拦截', async () => {
  const model = createMockModel([{ type: 'question', text: '哪个目录？' }])
  const events = [start, ...await requestModelStep(model, [start])]
  const turn = replayTurn(events)
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.question, '哪个目录？')
  await assert.rejects(requestModelStep(model, events), /已经结束/)
})

await test('取消不消耗脚本，回复用完后报告耗尽', async () => {
  const reply = { type: 'final', text: '完成' } as const
  const model = createMockModel([reply])
  const signal = AbortSignal.abort()
  await assert.rejects(requestModelStep(model, [start], signal))
  await assert.rejects(model.respond([], signal))
  assert.deepEqual(await model.respond([]), reply)
  await assert.rejects(model.respond([]), /耗尽/)
})

await test('请求期间取消时丢弃迟到的回复', async () => {
  const controller = new AbortController()
  const model: Model = {
    respond(_messages, signal) {
      assert.equal(signal, controller.signal)
      controller.abort()
      return Promise.resolve({ type: 'final', text: '迟到的回复' })
    },
  }
  await assert.rejects(requestModelStep(model, [start], controller.signal), { name: 'AbortError' })
})

await test('拒绝空白文本、空调用批次、空白工具名和重复调用 ID', async () => {
  const invalid: [ModelReply, RegExp][] = [
    [{ type: 'progress', text: ' ' }, /空/],
    [{ type: 'question', text: ' ' }, /空/],
    [{ type: 'final', text: ' ' }, /空/],
    [{ type: 'tools', calls: [] }, /空/],
    [{ type: 'tools', calls: [{ ...a, name: ' ' }] }, /工具名/],
    [{ type: 'tools', calls: [a, a] }, /重复/],
  ]
  for (const [reply, error] of invalid) {
    await assert.rejects(requestModelStep(createMockModel([reply]), [start]), error)
  }
})
