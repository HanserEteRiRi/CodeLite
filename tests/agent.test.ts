import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAgentTurn } from '../src/core/agent.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import type { ModelMessage, ModelReply } from '../src/core/model.ts'
import { replayTurn } from '../src/core/turn.ts'

const defaults = {
  turnId: 't1',
  userMessage: '检查两个文件',
  executeTool: () => assert.fail('不应执行工具'),
}
const batch: ModelReply = {
  type: 'tools',
  calls: ['A', 'B'].map(id => ({ id, name: 'read_file', input: { path: id } })),
}

await test('串行执行工具，隐藏异常细节，按调用 ID 反馈结果后结束回合', async () => {
  const mock = createMockModel([
    { type: 'progress', text: '开始检查' },
    batch,
    { type: 'final', text: '只有 B 成功' },
  ])
  const history: (readonly ModelMessage[])[] = []
  const order: string[] = []
  const events = await runAgentTurn({
    ...defaults,
    model: {
      respond(messages, signal) {
        history.push(messages)
        return mock.respond(messages, signal)
      },
    },
    async executeTool({ id }) {
      order.push('开始' + id)
      await Promise.resolve()
      order.push('结束' + id)
      if (id === 'A') throw new Error('私密路径')
      return { status: 'success', output: '内容' }
    },
  })
  assert.deepEqual(order, ['开始A', '结束A', '开始B', '结束B'])
  const turn = replayTurn(events)
  assert.equal(turn.userMessage, defaults.userMessage)
  assert.deepEqual(turn.progress, ['开始检查'])
  assert.equal(turn.status, 'completed')
  assert.equal(turn.answer, '只有 B 成功')
  assert.doesNotMatch(JSON.stringify(events), /私密路径/)
  assert.equal(history.length, 3)
  assert.deepEqual(history.at(-1)?.slice(-2), [
    { type: 'tool.result', callId: 'A', status: 'error', output: turn.tools[0]?.output },
    { type: 'tool.result', callId: 'B', status: 'success', output: '内容' },
  ])
})

await test('工具追问时记录问题，取消余下调用并等待用户', async () => {
  const calls: string[] = []
  const question = '哪个目录？'
  const turn = replayTurn(await runAgentTurn({
    ...defaults,
    model: createMockModel([batch]),
    executeTool({ id }) {
      calls.push(id)
      return Promise.resolve({ question })
    },
  }))
  assert.deepEqual(calls, ['A'])
  assert.deepEqual(turn.tools.map(t => t.status), ['success', 'cancelled'])
  assert.equal(turn.tools[0]?.output, question)
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.question, question)
})

await test('模型直接追问后停止请求', async () => {
  const model = createMockModel([{ type: 'question', text: '继续吗？' }])
  const turn = replayTurn(await runAgentTurn({ ...defaults, model }))
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.question, '继续吗？')
})

await test('持续报告进度时严格限制模型请求次数，默认上限为 12', async () => {
  for (const options of [{}, { maxSteps: 2 }]) {
    let requests = 0
    const events = await runAgentTurn({
      ...defaults,
      ...options,
      model: {
        respond() {
          if (++requests > 12) throw new Error('请求次数过多')
          return Promise.resolve({ type: 'progress', text: '处理中' } as const)
        },
      },
    })
    const turn = replayTurn(events)
    assert.equal(requests, options.maxSteps ?? 12)
    assert.equal(turn.progress.length, requests)
    assert.equal(turn.status, 'failed')
    assert.match(turn.reason, /上限/)
  }
})

await test('拒绝非法步数上限', async () => {
  const model = createMockModel([])
  for (const maxSteps of [0, -1, 1.5, Infinity, NaN]) {
    await assert.rejects(runAgentTurn({ ...defaults, model, maxSteps }), RangeError)
  }
})

await test('区分模型失败和请求前取消', async () => {
  const options = { ...defaults, model: createMockModel([]) }
  assert.equal(replayTurn(await runAgentTurn(options)).status, 'failed')
  const events = await runAgentTurn({ ...options, signal: AbortSignal.abort() })
  assert.equal(replayTurn(events).status, 'cancelled')
})

await test('工具执行中取消时保留未知结果，未启动的调用标为取消', async () => {
  const controller = new AbortController()
  const calls: string[] = []
  const events = await runAgentTurn({
    ...defaults,
    model: createMockModel([batch]),
    signal: controller.signal,
    executeTool({ id }, signal) {
      calls.push(id)
      controller.abort()
      signal?.throwIfAborted()
      return Promise.resolve({ status: 'success', output: '完成' })
    },
  })
  const turn = replayTurn(events)
  assert.deepEqual(calls, ['A'])
  assert.deepEqual(turn.tools.map(t => t.status), ['unresolved', 'cancelled'])
  assert.equal(turn.status, 'cancelled')
})

await test('空白工具追问使回合失败，后续调用不启动', async () => {
  const calls: string[] = []
  const turn = replayTurn(await runAgentTurn({
    ...defaults,
    model: createMockModel([batch]),
    executeTool({ id }) {
      calls.push(id)
      return Promise.resolve({ question: '   ' })
    },
  }))
  assert.deepEqual(calls, ['A'])
  assert.deepEqual(turn.tools.map(t => t.status), ['error', 'cancelled'])
  assert.equal(turn.status, 'failed')
})

await test('取消后仍保留工具明确返回的成功结果', async () => {
  const controller = new AbortController()
  const calls: string[] = []
  const turn = replayTurn(await runAgentTurn({
    ...defaults,
    model: createMockModel([batch]),
    signal: controller.signal,
    executeTool({ id }) {
      calls.push(id)
      controller.abort()
      return Promise.resolve({ status: 'success', output: '已完成' })
    },
  }))
  assert.deepEqual(calls, ['A'])
  assert.deepEqual(turn.tools.map(t => t.status), ['success', 'cancelled'])
  assert.equal(turn.tools[0]?.output, '已完成')
  assert.equal(turn.status, 'cancelled')
})
