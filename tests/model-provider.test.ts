import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChat } from '../src/ask.ts'
import type { ModelReply } from '../src/core/model.ts'
import { probeModel } from '../src/model-connection.ts'
import { selectProvider, type ModelProvider } from '../src/model-provider.ts'

await test('协议只从内置列表选择，未知名称不回退或作为路径导入', () => {
  assert.equal(selectProvider({}).id, 'anthropic')
  assert.equal(selectProvider({ CODELITE_PROVIDER: ' anthropic ' }), selectProvider({}))
  for (const id of ['constructor', '__proto__', './private.ts']) {
    assert.throws(() => selectProvider({ CODELITE_PROVIDER: id }), /CODELITE_PROVIDER/)
  }
})

await test('替换协议后连接检测和会话共用适配器，读取仍由 Agent 审批，失败回合不提交', async () => {
  const events: string[] = []
  const provider: ModelProvider = {
    id: 'fixture', label: '离线替身', probeTokens: 4,
    probe(connection, prompt, signal) {
      assert.equal(connection.model, 'fixture-model')
      assert.equal(prompt, 'Reply with OK.')
      assert.equal(signal.aborted, false)
      events.push('probe')
      return Promise.resolve({ ok: true, capped: false, usage: undefined })
    },
    createSession(input) {
      const tool = input.tools.find(tool => tool.name === 'read_file')
      assert.equal(tool?.inputSchema.type, 'object')
      assert.ok(tool && !('execute' in tool) && !('input_schema' in tool))
      assert.match(input.systemPrompt(0), /fixture-instructions/)
      assert.doesNotMatch(input.systemPrompt(0), /fixture-credential/)
      events.push('session')
      let count = 0
      return Promise.resolve({
        messageCount: 0,
        startTurn() {
          count++
          return {
            respond(messages): Promise<ModelReply> {
              if (count > 1) return Promise.reject(new Error('fixture failure'))
              const last = messages.at(-1)
              if (last?.type === 'user.message') {
                return Promise.resolve({
                  type: 'tools', calls: [{ id: 'read', name: 'read_file', input: { path: 'fixture.txt' } }],
                })
              }
              assert.equal(last?.type, 'tool.result')
              assert.equal(last.status, 'denied')
              events.push('denied')
              return Promise.resolve({ type: 'final', text: '已跳过' })
            },
            remember(history) {
              assert.equal(history.at(-1)?.type, 'assistant.final')
              events.push('commit')
              return { summarized: false, snipped: false }
            },
          }
        },
        clear() { events.push('clear') },
        checkpoint: () => ({}),
        context: () => ({ input: 7, limit: 10000, source: 'estimate' }),
        compact: () => Promise.resolve({ changed: false, message: '无历史' }),
      })
    },
  }
  const config = {
    provider, baseURL: 'https://fixture.invalid', apiKey: 'fixture-credential', model: 'fixture-model',
    contextWindow: 20000, autoCompact: false,
  }
  const signal = new AbortController().signal
  assert.ok((await probeModel(config, signal)).ok)
  const chat = await createChat(config, {
    projectInstructions: 'fixture-instructions', signal,
    confirmRead: () => {
      events.push('review')
      return Promise.resolve(false)
    },
    reviewEdit: () => assert.fail(), reviewCommand: () => assert.fail(),
    onText: () => {}, onEvent: () => {}, onError: () => {},
  })
  try {
    assert.equal((await chat.send('测试')).status, 'completed')
    assert.equal((await chat.send('失败')).status, 'failed')
    assert.equal(chat.context().input, 7)
    assert.equal(await chat.compact(), '无历史')
    await chat.clear()
    assert.deepEqual(events, ['probe', 'session', 'review', 'denied', 'commit', 'clear'])
  } finally {
    await chat.close()
  }
})
