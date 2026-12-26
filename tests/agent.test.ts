import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAgentTurn, type AgentOptions } from '../src/core/agent.ts'
import type { ToolPermissions } from '../src/core/approval.ts'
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

function journal(records: unknown[]): Pick<AgentOptions, 'onToolStart' | 'onToolEnd'> {
  return {
    async onToolStart(tool) {
      await Promise.resolve()
      records.push(tool)
    },
    async onToolEnd(tool) {
      await Promise.resolve()
      records.push(tool)
    },
  }
}

await test('串行执行工具，隐藏异常细节，按调用 ID 反馈结果后结束回合', async () => {
  const mock = createMockModel([
    { type: 'progress', text: '开始检查' },
    batch,
    { type: 'final', text: '只有 B 成功' },
  ])
  const history: (readonly ModelMessage[])[] = []
  const order: unknown[] = []
  const events = await runAgentTurn({
    ...defaults,
    ...journal(order),
    onEvent(event) {
      if (event.type === 'tool.result') order.push('公布' + event.callId)
    },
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
  assert.deepEqual(order, [
    { id: 'A', name: 'read_file' }, '开始A', '结束A', { id: 'A', status: 'error' }, '公布A',
    { id: 'B', name: 'read_file' }, '开始B', '结束B', { id: 'B', status: 'success' }, '公布B',
  ])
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

await test('工具日志写入失败立即退出，未公布结果且释放本轮权限', async () => {
  for (const failAt of ['start', 'end']) {
    const failure = new Error('日志写入失败')
    const order: string[] = []
    let permissions: ToolPermissions | undefined
    await assert.rejects(runAgentTurn({
      ...defaults,
      model: createMockModel([batch, { type: 'final', text: '完成' }]),
      onToolStart({ id }) {
        order.push('记录开始' + id)
        return failAt === 'start' ? Promise.reject(failure) : Promise.resolve()
      },
      onToolEnd({ status }) {
        order.push(status)
        return Promise.reject(failure)
      },
      onEvent(event) {
        if (event.type === 'tool.result') order.push('公布')
      },
      reviewCommand: ({ requestId }) => Promise.resolve({ requestId, decision: 'once' }),
      executeTool({ id }, _, access) {
        permissions = access
        order.push('执行' + id)
        return Promise.resolve({ status: 'denied', output: '未授权' })
      },
    }), error => error === failure)
    assert.deepEqual(order, failAt === 'start' ? ['记录开始A'] : ['记录开始A', '执行A', 'denied'])
    if (failAt === 'end') {
      assert.ok(permissions)
      assert.equal(await permissions.approveCommand({ executable: 'test', args: [], cwd: '.', timeoutMs: 1 }), false)
    }
  }
})

await test('等待开始记录时取消，已登记的调用明确记为取消，不启动任何工具', async () => {
  const controller = new AbortController()
  const records: unknown[] = []
  const events = await runAgentTurn({
    ...defaults,
    ...journal(records),
    model: createMockModel([batch]),
    signal: controller.signal,
    async onToolStart(tool) {
      await Promise.resolve()
      records.push(tool)
      controller.abort()
    },
    executeTool({ id }) {
      records.push(id)
      return Promise.resolve({ status: 'success', output: '完成' })
    },
  })
  assert.deepEqual(records, [{ id: 'A', name: 'read_file' }, { id: 'A', status: 'cancelled' }])
  assert.deepEqual(replayTurn(events).tools.map(t => t.status), ['cancelled', 'cancelled'])
})

await test('工具追问时记录问题，取消余下调用并等待用户', async () => {
  const calls: unknown[] = []
  const question = '哪个目录？'
  const turn = replayTurn(await runAgentTurn({
    ...defaults,
    ...journal(calls),
    model: createMockModel([batch]),
    executeTool({ id }) {
      calls.push(id)
      return Promise.resolve({ question })
    },
  }))
  assert.deepEqual(calls, [{ id: 'A', name: 'read_file' }, 'A', { id: 'A', status: 'success' }])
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
  const calls: unknown[] = []
  const events = await runAgentTurn({
    ...defaults,
    ...journal(calls),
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
  assert.deepEqual(calls, [{ id: 'A', name: 'read_file' }, 'A'])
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
