import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contextBudget, readTokenUsage } from '../src/core/context.ts'

await test('用量统计允许省略缓存，拒绝异常字段及合计溢出', () => {
  const usage = { input_tokens: 10, output_tokens: 5 }
  assert.deepEqual(readTokenUsage(usage), { input: 10, output: 5 })
  assert.deepEqual(readTokenUsage({ ...usage, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 }),
    { input: 60, output: 5 })
  for (const invalid of [
    undefined, null, [], {}, { input_tokens: 1 }, { ...usage, input_tokens: '10' },
    { ...usage, output_tokens: -1 }, { ...usage, cache_read_input_tokens: 0.5 },
    { ...usage, cache_creation_input_tokens: NaN }, { ...usage, output_tokens: Infinity },
    { ...usage, input_tokens: Number.MAX_SAFE_INTEGER },
    { ...usage, cache_read_input_tokens: Number.MAX_SAFE_INTEGER },
  ]) assert.equal(readTokenUsage(invalid), undefined)
})

const request = {
  system: '编程助手', tools: [{ name: 'read_file' }],
  messages: [{ role: 'user', content: '项目说明🍊' }],
}

await test('首次估算计入系统提示、工具和消息的 UTF-8 字节，扣除输出预留', () => {
  const input = Math.ceil(Buffer.byteLength(JSON.stringify(request), 'utf8') / 3)
  assert.deepEqual(contextBudget(request), { input, limit: 119808, source: 'estimate' })
})

await test('校准后仅估算新增消息，覆盖消息数无效时回退到完整估算', () => {
  const calibration = { messageCount: 1, usage: { input: 60, output: 5 } }
  const expected = { input: 65, limit: 1808, source: 'calibrated' }
  assert.deepEqual(contextBudget(request, 10000, calibration), expected)
  const extra = [{ role: 'user', content: '下一问' }]
  const extended = { ...request, messages: [...request.messages, ...extra] }
  assert.deepEqual(contextBudget(extended, 10000, calibration), {
    ...expected, input: 65 + Math.ceil(Buffer.byteLength(JSON.stringify(extra)) / 3),
  })
  for (const messageCount of [-1, 0.5, 2]) {
    assert.deepEqual(contextBudget(request, 10000, { ...calibration, messageCount }), contextBudget(request, 10000))
  }
})
