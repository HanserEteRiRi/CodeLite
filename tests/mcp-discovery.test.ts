import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discoverMcpTools } from '../src/mcp-discovery.ts'

const hello = {
  protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
}
const find = { name: 'docs.find', inputSchema: { type: 'object' } }

function fake(...results: unknown[]) {
  const calls: { method: string, params?: Record<string, unknown> }[] = []
  const rpc = {
    request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params })
      return Promise.resolve(results.shift())
    },
    notify(method: string) {
      calls.push({ method })
    },
  }
  return { calls, rpc }
}

await test('MCP 握手后才分页获取工具，保留输入定义，不发起工具调用', async () => {
  const second = { ...find, name: 'list' }
  const { rpc, calls } = fake(hello, { tools: [find], nextCursor: 'opaque' }, { tools: [second] })
  const result = await discoverMcpTools(rpc)
  assert.deepEqual(result.tools, [find, second])
  assert.equal(result.protocolVersion, hello.protocolVersion)
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
  assert.equal(calls[0]?.params?.protocolVersion, '2025-11-25')
  assert.deepEqual(calls[2]?.params, {})
  assert.deepEqual(calls[3]?.params, { cursor: 'opaque' })
})

await test('MCP 协商兼容版本，未声明工具时只完成握手', async () => {
  const { rpc, calls } = fake({ ...hello, protocolVersion: '2024-11-05', capabilities: {} })
  const result = await discoverMcpTools(rpc)
  assert.equal(result.protocolVersion, '2024-11-05')
  assert.deepEqual(result.tools, [])
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'notifications/initialized'])
})

await test('MCP 拒绝不支持的版本和畸形握手，不发送 initialized', async () => {
  for (const response of [null, {}, { ...hello, protocolVersion: 'future' }, { ...hello, serverInfo: null },
    { ...hello, capabilities: [] }, { ...hello, capabilities: { tools: true } }]) {
    const { rpc, calls } = fake(response)
    await assert.rejects(discoverMcpTools(rpc))
    assert.equal(calls.length, 1)
  }
})

await test('MCP 服务不断翻页或一次声明过多工具时中止发现', async () => {
  const pages = Array.from({ length: 16 }, (_, index) => ({ tools: [], nextCursor: String(index) }))
  await assert.rejects(discoverMcpTools(fake(hello, ...pages).rpc), /16 页/)
  const tools = Array.from({ length: 513 }, (_, index) => ({ ...find, name: 'tool' + index }))
  await assert.rejects(discoverMcpTools(fake(hello, { tools }).rpc), /512 项/)
})

await test('MCP 工具列表拒绝危险名称、无效输入定义、重名和循环游标', async () => {
  for (const tool of [null, { name: 'bad' }, { ...find, name: 'bad\u001b[2J' }, { ...find, inputSchema: { type: 'string' } }]) {
    await assert.rejects(discoverMcpTools(fake(hello, { tools: [tool] }).rpc))
  }
  const page = { tools: [find], nextCursor: 'loop' }
  for (const next of [{ tools: [find] }, { tools: [], nextCursor: 'loop' }, { tools: [], nextCursor: 3 }]) {
    await assert.rejects(discoverMcpTools(fake(hello, page, next).rpc))
  }
})
