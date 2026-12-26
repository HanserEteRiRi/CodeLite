import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ModelMessage, ModelReply } from '../src/core/model.ts'
import type { ModelProvider, SessionInput } from '../src/model-provider.ts'
import { probeTools } from '../src/tool-probe.ts'

const call = { id: 'fixture-id', name: 'probe_value', input: {} }
const request: ModelReply = { type: 'tools', calls: [call] }
const signal = new AbortController().signal

function fixture(reply: (
  messages: readonly ModelMessage[], input: SessionInput, active: AbortSignal,
) => ModelReply | Promise<ModelReply>) {
  const steps: string[] = []
  const provider: ModelProvider = {
    id: 'fixture', label: '离线替身', probeTokens: 1,
    probe: () => assert.fail(),
    createSession(input, restored) {
      steps.push('session')
      assert.equal(restored, undefined)
      return Promise.resolve({
        messageCount: 0,
        startTurn() {
          steps.push('turn')
          return {
            respond(messages, active) {
              steps.push('request')
              assert.ok(active)
              return Promise.resolve(reply(messages, input, active))
            },
            remember: () => assert.fail(),
          }
        },
        checkpoint: () => assert.fail(), compact: () => assert.fail(),
        context: () => assert.fail(), clear: () => assert.fail(),
      })
    },
  }
  return {
    steps,
    config: {
      provider, baseURL: 'https://fixture.invalid', apiKey: 'fixture-secret',
      model: 'fixture', contextWindow: 20000, autoCompact: true,
    },
  }
}

function outputOf(messages: readonly ModelMessage[]) {
  const last = messages.at(-1)
  assert.equal(last?.type, 'tool.result')
  assert.equal(last.callId, call.id)
  assert.equal(last.status, 'success')
  assert.match(last.output, /^[a-f0-9]{12}$/)
  return last.output
}

await test('隔离会话只提供一个空参数工具，同一回合回传结果并合计两次用量', async () => {
  let first: readonly ModelMessage[] = []
  let deadline: AbortSignal | undefined
  let value = ''
  const { steps, config } = fixture((messages, input, active) => {
    assert.equal(input.autoCompact, false)
    assert.equal(input.maxOutputTokens, 512)
    assert.deepEqual(input.tools.map(tool => tool.name), ['probe_value'])
    assert.deepEqual(input.tools[0]?.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
    assert.doesNotMatch(input.systemPrompt(0) + JSON.stringify(messages), /fixture-secret/)
    input.onText('private-stream')
    if (!first.length) {
      first = messages
      deadline = active
      assert.equal(messages.length, 1)
      assert.equal(messages[0]?.type, 'user.message')
      input.onUsage({ input: 11, output: 2 })
      return request
    }
    assert.equal(active, deadline)
    assert.deepEqual(messages.slice(0, -1), [...first, { type: 'tool.requested', call }])
    value = outputOf(messages)
    input.onUsage({ input: 20, output: 5 })
    return { type: 'final', text: ' ' + value + '\n' }
  })
  const result = await probeTools(config, signal)
  assert.equal(result.ok, true)
  assert.deepEqual(result.usage, { input: 31, output: 7 })
  assert.ok(result.ms >= 0)
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret|private-stream/)
  assert.ok(!JSON.stringify(result).includes(value))
  assert.deepEqual(steps, ['session', 'turn', 'request', 'request'])
})

await test('只有一次报告用量时不把部分用量当作合计', async () => {
  for (const reportAt of [1, 3]) {
    const { config } = fixture((messages, input) => {
      if (messages.length === reportAt) input.onUsage({ input: 10, output: 2 })
      return messages.length === 1 ? request : { type: 'final', text: outputOf(messages) }
    })
    const result = await probeTools(config, signal)
    assert.equal(result.ok, true)
    assert.equal(result.usage, undefined)
  }
})

await test('两次用量相加超出安全整数范围时不显示合计', async () => {
  const { config } = fixture((messages, input) => {
    input.onUsage({ input: Number.MAX_SAFE_INTEGER, output: 0 })
    return messages.length === 1 ? request : { type: 'final', text: outputOf(messages) }
  })
  const result = await probeTools(config, signal)
  assert.equal(result.ok, true)
  assert.equal(result.usage, undefined)
})

await test('拒绝直接答复、错误工具、空 ID、多次调用与不合规参数，不发送第二次请求', async () => {
  const invalid: ModelReply[] = [
    { type: 'final', text: 'private-text' },
    { type: 'tools', calls: [] },
    { type: 'tools', calls: [call, { ...call, id: 'other' }] },
    { type: 'tools', calls: [{ ...call, name: 'read_file' }] },
    { type: 'tools', calls: [{ ...call, id: ' ' }] },
    { type: 'tools', calls: [{ ...call, input: { extra: 'private-text' } }] },
  ]
  for (const input of [null, [], '']) {
    invalid.push({ type: 'tools', calls: [{ ...call, input: input as unknown as Record<string, unknown> }] })
  }
  for (const reply of invalid) {
    const { config, steps } = fixture(() => reply)
    const result = await probeTools(config, signal)
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.reason, /private-text/)
    assert.deepEqual(steps, ['session', 'turn', 'request'])
  }
})

await test('第二步拒绝继续调用、空白、追问与附加解释，绝不发第三次请求', async () => {
  for (const type of ['tools', 'empty', 'question', 'extra']) {
    const { config, steps } = fixture(messages => {
      if (messages.length === 1 || type === 'tools') return request
      const value = outputOf(messages)
      if (type === 'question') return { type, text: value }
      return { type: 'final', text: type === 'empty' ? ' ' : 'private-prefix ' + value }
    })
    const result = await probeTools(config, signal)
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.reason, /private-prefix|[a-f0-9]{12}/)
    assert.deepEqual(steps, ['session', 'turn', 'request', 'request'])
  }
})

await test('上游异常只显示适配器的安全诊断或固定提示', async () => {
  for (const report of [true, false]) {
    const { config, steps } = fixture((_, input) => {
      if (report) input.onError('服务拒绝请求')
      throw new Error('private-error fixture-secret')
    })
    const result = await probeTools(config, signal)
    assert.equal(result.ok, false)
    if (report) assert.equal(result.reason, '服务拒绝请求')
    assert.doesNotMatch(result.reason, /private-error|fixture-secret/)
    assert.deepEqual(steps, ['session', 'turn', 'request'])
  }
})

await test('预取消不开会话，首步取消后即使模型返回有效调用也不再请求', async () => {
  const controller = new AbortController()
  const { config, steps } = fixture(() => {
    controller.abort()
    return request
  })
  await assert.rejects(probeTools(config, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(steps, [])
  await assert.rejects(probeTools(config, controller.signal), { name: 'AbortError' })
  assert.deepEqual(steps, ['session', 'turn', 'request'])
})

await test('第二步等待时总时限中止请求', async () => {
  const { config, steps } = fixture(async (messages, _, active) => {
    if (messages.length > 1) await delay(1000, undefined, { signal: active })
    return request
  })
  const result = await probeTools(config, signal, 30)
  assert.equal(result.ok, false)
  assert.match(result.reason, /超时/)
  assert.deepEqual(steps, ['session', 'turn', 'request', 'request'])
})
