import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAgentTurn } from '../src/core/agent.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import { createToolRegistry, defineTool } from '../src/core/tools.ts'
import { replayTurn, type ToolCall } from '../src/core/turn.ts'
import { askUserTool } from '../src/tools/ask-user.ts'

function call(name: string, input: ToolCall['input'] = {}): ToolCall {
  return { id: 'A', name, input }
}

function example(name: string, description = '测试工具') {
  return defineTool({
    name, description,
    parse: () => true,
    run: () => { throw new Error('内部细节') },
  })
}

await test('工具目录只公开名称和描述，拒绝重名和无效元数据', () => {
  const tool = example('demo')
  assert.deepEqual(createToolRegistry([tool]).catalog, [{ name: 'demo', description: '测试工具' }])
  assert.throws(() => createToolRegistry([tool, example('demo')]), /重复/)
  for (const name of [' ', ' demo', 'demo ']) {
    assert.throws(() => createToolRegistry([example(name)]), /名称/)
  }
  assert.throws(() => createToolRegistry([example('demo', ' ')]), /描述/)
})

await test('校验通过才运行，传递转换后的参数和取消信号', async () => {
  const received: (AbortSignal | undefined)[] = []
  const tool = defineTool({
    name: 'echo',
    description: '回显文本',
    parse: input => typeof input.text === 'string' ? input.text.trim() : undefined,
    run(text, signal) {
      received.push(signal)
      return { status: 'success', output: text }
    },
  })
  const { executeTool } = createToolRegistry([tool])
  const valid = call('echo', { text: ' 你好 ' })
  const signal = new AbortController().signal
  assert.deepEqual(await executeTool(valid, signal), { status: 'success', output: '你好' })
  const invalid = await executeTool(call('echo', { text: 1 }))
  assert.ok('status' in invalid && invalid.status === 'error')
  assert.match(invalid.output, /参数/)
  await assert.rejects(executeTool(valid, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(received.length, 1)
  assert.equal(received[0], signal)
})

await test('未知工具和工具异常返回错误，隐藏底层异常细节', async () => {
  const { executeTool } = createToolRegistry([example('demo')])
  for (const name of ['missing', 'toString', '__proto__']) {
    const result = await executeTool(call(name))
    assert.ok('status' in result && result.status === 'error')
    assert.match(result.output, /未知工具/)
  }
  const failed = await executeTool(call('demo'))
  assert.ok('status' in failed && failed.status === 'error')
  assert.doesNotMatch(failed.output, /内部细节/)
})

await test('ask_user 只接受单个非空字符串字段 question', async () => {
  const { executeTool } = createToolRegistry([askUserTool])
  for (const input of [{}, { question: 1 }, { question: '  ' }, { question: '继续吗？', extra: true }]) {
    const result = await executeTool(call('ask_user', input))
    assert.ok('status' in result && result.status === 'error')
    assert.match(result.output, /参数/)
  }
})

await test('ask_user 修剪问题后等待用户，同批后续工具不会运行', async () => {
  let runs = 0
  const count = defineTool({
    name: 'count',
    description: '增加计数',
    parse: () => true,
    run() {
      runs++
      return { status: 'success', output: '已增加' }
    },
  })
  const { executeTool } = createToolRegistry([askUserTool, count])
  const model = createMockModel([{ type: 'tools', calls: [
    call('ask_user', { question: ' 继续吗？ ' }),
    { id: 'B', name: 'count', input: {} },
  ] }])
  const turn = replayTurn(await runAgentTurn({ turnId: 't1', userMessage: '计数', model, executeTool }))
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.question, '继续吗？')
  assert.equal(turn.tools[0]?.output, turn.question)
  assert.deepEqual(turn.tools.map(t => t.status), ['success', 'cancelled'])
  assert.equal(runs, 0)
})
