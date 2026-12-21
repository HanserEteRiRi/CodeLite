import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  getMcpPrompt, listMcpPrompts, McpPromptError, validatePromptArguments, validPromptName,
} from '../src/mcp-prompts.ts'

const prompt = {
  name: 'review.code', title: '审查', description: '检查代码',
  arguments: [{ name: 'code', required: true }, { name: '语言', description: '可选' }],
}

function fake(...responses: unknown[]) {
  const calls: { method: string, params: Record<string, unknown> }[] = []
  return {
    calls,
    request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params })
      return Promise.resolve(responses.shift())
    },
  }
}

await test('分页保留提示词参数定义，忽略额外字段并补全缺省参数列表', async () => {
  const rpc = fake({ prompts: [{ ...prompt, extra: 1 }], nextCursor: 'a+b=' }, { prompts: [{ name: '总结' }] })
  assert.deepEqual(await listMcpPrompts(rpc), [prompt, { name: '总结', arguments: [] }])
  assert.deepEqual(rpc.calls, [
    { method: 'prompts/list', params: {} },
    { method: 'prompts/list', params: { cursor: 'a+b=' } },
  ])
})

await test('拒绝重复名称、无效游标及超限分页', async () => {
  const first = { prompts: [prompt], nextCursor: 'next' }
  await assert.rejects(listMcpPrompts(fake(first, { prompts: [prompt] })), McpPromptError)
  for (const nextCursor of ['next', '', 'x'.repeat(8193), null, 1]) {
    await assert.rejects(listMcpPrompts(fake(first, { prompts: [], nextCursor })), McpPromptError)
  }
  const rpc = fake(...Array.from({ length: 16 }, (_, i) => ({ prompts: [], nextCursor: String(i) })))
  await assert.rejects(listMcpPrompts(rpc), /16 页/)
  assert.equal(rpc.calls.length, 16)
  const prompts = Array.from({ length: 512 }, (_, i) => ({ name: String(i) }))
  assert.equal((await listMcpPrompts(fake({ prompts }))).length, 512)
  await assert.rejects(listMcpPrompts(fake(first, { prompts })), /512 项/)
})

await test('拒绝畸形提示词、无效参数和重复参数', async () => {
  for (const name of [1, '', 'x\n', 'a\u202eb', 'x'.repeat(129)]) {
    assert.equal(validPromptName(name), false)
    await assert.rejects(listMcpPrompts(fake({ prompts: [{ name }] })), McpPromptError)
  }
  for (const patch of [{ title: 1 }, { description: 'x'.repeat(8193) }, { arguments: {} },
    { arguments: [{ name: 'a' }, { name: 'a' }] }, { arguments: [{ name: 'a', required: 1 }] },
    { arguments: [null] }, { arguments: [{ name: ' ' }] }, { arguments: [{ name: 'a', description: 2 }] },
    { arguments: Array.from({ length: 129 }, (_, i) => ({ name: String(i) })) }]) {
    await assert.rejects(listMcpPrompts(fake({ prompts: [{ ...prompt, ...patch }] })), McpPromptError)
  }
})

await test('发送前校验必填项、未知参数、原型、类型和 UTF-8 总字节数，不回显输入', async () => {
  const rpc = fake()
  for (const input of [null, [], {}, { code: false }, { code: 'SECRET', constructor: 'x' },
    { code: 'SECRET', ['__proto__']: 'x' }, Object.create({ code: 'x' }), { code: '文'.repeat(11000) }]) {
    await assert.rejects(getMcpPrompt(rpc, prompt, input), error =>
      error instanceof McpPromptError && !error.message.includes('SECRET'))
  }
  assert.equal(rpc.calls.length, 0)
  assert.deepEqual(validatePromptArguments(prompt, { code: '' }), { code: '' })
  const special = { name: 'special', arguments: [{ name: '__proto__', required: true }] }
  assert.throws(() => validatePromptArguments(special, {}), McpPromptError)
  const args = { ['__proto__']: 'ok' }
  assert.deepEqual(validatePromptArguments(special, args), args)
})

await test('按序保留两种角色的文本，其他内容只计数，不请求嵌入资源或链接', async () => {
  const blocks = [
    { type: 'text', text: '问题' }, { type: 'image', data: 'YQ==', mimeType: 'image/png' },
    { type: 'audio', data: 'YQ==', mimeType: 'audio/wav' },
    { type: 'resource', resource: { uri: 'docs://example', text: '正文' } },
    { type: 'resource_link', uri: 'docs://example', name: '文档' }, { type: 'text', text: '回答' },
  ]
  const rpc = fake({ messages: blocks.map((content, i) => ({ role: i ? 'assistant' : 'user', content })) })
  const input = { code: ' a\nb ', 语言: 'TS' }
  assert.deepEqual(await getMcpPrompt(rpc, prompt, input), {
    messages: [{ role: 'user', text: '问题' }, { role: 'assistant', text: '回答' }], omitted: 4,
  })
  assert.deepEqual(rpc.calls, [{ method: 'prompts/get', params: { name: prompt.name, arguments: input } }])
})

await test('拒绝无效角色、畸形内容和未知类型', async () => {
  for (const response of [null, {}, { messages: 1 }, { messages: [null] },
    { messages: [{ role: 'system', content: { type: 'text', text: 'SECRET' } }] },
    ...[[], null, { type: 'text', text: 1 }, { type: 'image' }, { type: 'unknown' }]
      .map(content => ({ messages: [{ role: 'user', content }] }))]) {
    await assert.rejects(getMcpPrompt(fake(response), prompt, { code: 'x' }), McpPromptError)
  }
})
