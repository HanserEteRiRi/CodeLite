import type Anthropic from '@anthropic-ai/sdk'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type OpenAI from 'openai'
import type { Blocks } from '../src/model-session.ts'
import { openAIInput, openAITools } from '../src/openai-history.ts'

await test('历史按原顺序展开文本、调用和乱序结果，错误保留原文', () => {
  const prompt = { role: 'user', content: '检查项目' } as const
  const summary = { role: 'assistant', content: '历史摘要' } as const
  const output = '{"preview":"已省略"}'
  assert.deepEqual(openAIInput([
    prompt, summary,
    { role: 'assistant', content: [
      { type: 'text', text: '检查文件', cache_control: { type: 'ephemeral' } },
      { type: 'tool_use', id: 'a', name: 'read', input: { path: '一.txt' } },
      { type: 'tool_use', id: 'b', name: 'list', input: {} },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'b', content: output },
      { type: 'tool_result', tool_use_id: 'a', content: '权限不足', is_error: true },
    ] },
  ], new Map()), [
    prompt, summary,
    { role: 'assistant', content: '检查文件' },
    { type: 'function_call', call_id: 'a', name: 'read', arguments: '{"path":"一.txt"}' },
    { type: 'function_call', call_id: 'b', name: 'list', arguments: '{}' },
    { type: 'function_call_output', call_id: 'b', output },
    { type: 'function_call_output', call_id: 'a', output: '工具调用失败或被拒绝\n权限不足' },
  ])
})

await test('相同调用 ID 只在本轮原数组上恢复原生推理、消息和调用', () => {
  const blocks: Blocks = [{ type: 'tool_use', id: 'a', name: 'read', input: {} }]
  const native: OpenAI.Responses.ResponseInput = [
    { type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'opaque' },
    { type: 'message', role: 'assistant', content: '继续读取' },
    { type: 'function_call', id: 'fc', call_id: 'a', name: 'read', arguments: '{ }' },
  ]
  assert.deepEqual(openAIInput([
    { role: 'assistant', content: structuredClone(blocks) },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: '旧结果' }] },
    { role: 'assistant', content: '完成' },
    { role: 'user', content: '再读' },
    { role: 'assistant', content: blocks },
  ], new Map([[blocks, native]])), [
    { type: 'function_call', call_id: 'a', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: '旧结果' },
    { role: 'assistant', content: '完成' },
    { role: 'user', content: '再读' },
    ...native,
  ])
})

await test('拒绝系统角色、原生思维块、错位调用和非文本结果', () => {
  for (const message of [
    { role: 'system', content: '指令' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '推理', signature: 'sig' }] },
    { role: 'user', content: [{ type: 'tool_use', id: 'a', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [] }] },
  ]) assert.throws(() => openAIInput([message as Anthropic.MessageParam], new Map()), /不支持/)
})

await test('工具参数保持可选，超长 MCP 名称在声明与恢复时一致', () => {
  const inputSchema = { type: 'object', properties: { path: { type: 'string' } } } as const
  const short = 'a'.repeat(64)
  const names = [short, short + 'x', short + 'y']
  const tools = openAITools(names.map(name => ({ name, description: '读取', inputSchema })))
  assert.deepEqual(tools[0], { type: 'function', name: short, description: '读取', parameters: inputSchema, strict: false })
  assert.equal(new Set(tools.map(tool => tool.name)).size, 3)
  for (const [index, tool] of tools.entries()) {
    assert.match(tool.name, /^[a-zA-Z0-9_-]{64}$/)
    assert.deepEqual(openAIInput([{ role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: names[index]!, input: {} },
    ] }], new Map()), [{ type: 'function_call', call_id: 'a', name: tool.name, arguments: '{}' }])
  }
})
