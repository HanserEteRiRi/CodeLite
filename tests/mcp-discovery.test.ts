import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discoverMcp } from '../src/mcp-discovery.ts'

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

await test('MCP 目录命令只查询所选能力，资源列表失败时保留 Agent 已发现的工具', async () => {
  const both = { ...hello, capabilities: { tools: {}, resources: {} } }
  const resource = { uri: 'docs:guide', name: 'Guide' }
  const onlyResources = fake(both, { resources: [resource] })
  assert.deepEqual((await discoverMcp(onlyResources.rpc, 'resources')).resources, [resource])
  assert.deepEqual(onlyResources.calls.map(c => c.method), ['initialize', 'notifications/initialized', 'resources/list'])
  const onlyTools = fake(both, { tools: [find] })
  assert.deepEqual((await discoverMcp(onlyTools.rpc)).resources, [])
  assert.deepEqual(onlyTools.calls.map(c => c.method), ['initialize', 'notifications/initialized', 'tools/list'])
  const agent = await discoverMcp(fake(both, { tools: [find] }, { resources: null }).rpc, 'agent')
  assert.deepEqual(agent.tools, [find])
  assert.deepEqual(agent.resources, [])
  assert.ok(agent.resourcesFailed)
  await assert.rejects(discoverMcp(fake(both, { resources: null }).rpc, 'resources'))
})

await test('模板按能力单独发现，Agent 中资源与模板的目录错误互不影响', async () => {
  const all = { ...hello, capabilities: { tools: {}, resources: {}, prompts: {} } }
  const prompt = { name: 'review', arguments: [] }
  const resource = { name: 'Guide', uri: 'docs:guide' }
  const only = fake(all, { prompts: [prompt] })
  assert.deepEqual((await discoverMcp(only.rpc, 'prompts')).prompts, [prompt])
  assert.deepEqual(only.calls.map(c => c.method), ['initialize', 'notifications/initialized', 'prompts/list'])
  const broken = await discoverMcp(fake(all, { tools: [find] }, { resources: [resource] }, null).rpc, 'agent')
  assert.deepEqual(broken.tools, [find])
  assert.deepEqual(broken.resources, [resource])
  assert.ok(broken.promptsFailed)
  assert.deepEqual(broken.prompts, [])
  const agent = await discoverMcp(fake(all, { tools: [] }, null, { prompts: [prompt] }).rpc, 'agent')
  assert.ok(agent.resourcesFailed)
  assert.deepEqual(agent.prompts, [prompt])
  await assert.rejects(discoverMcp(fake(all, null).rpc, 'prompts'))
})

await test('MCP 握手后才分页获取工具，保留输入定义，不发起工具调用', async () => {
  const second = { ...find, name: 'list' }
  const { rpc, calls } = fake(hello, { tools: [find], nextCursor: 'opaque' }, { tools: [second] })
  const result = await discoverMcp(rpc)
  assert.deepEqual(result.tools, [find, second])
  assert.equal(result.protocolVersion, hello.protocolVersion)
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/list'])
  assert.equal(calls[0]?.params?.protocolVersion, '2025-11-25')
  assert.deepEqual(calls[2]?.params, {})
  assert.deepEqual(calls[3]?.params, { cursor: 'opaque' })
})

await test('MCP 协商兼容版本，未声明工具时只完成握手', async () => {
  const { rpc, calls } = fake({ ...hello, protocolVersion: '2024-11-05', capabilities: {} })
  const result = await discoverMcp(rpc)
  assert.equal(result.protocolVersion, '2024-11-05')
  assert.deepEqual(result.tools, [])
  assert.deepEqual(calls.map(call => call.method), ['initialize', 'notifications/initialized'])
})

await test('MCP 拒绝不支持的版本和畸形握手，不发送 initialized', async () => {
  for (const response of [null, {}, { ...hello, protocolVersion: 'future' }, { ...hello, serverInfo: null },
    { ...hello, capabilities: [] }, { ...hello, capabilities: { tools: true } }]) {
    const { rpc, calls } = fake(response)
    await assert.rejects(discoverMcp(rpc))
    assert.equal(calls.length, 1)
  }
})

await test('MCP 服务不断翻页或一次声明过多工具时中止发现', async () => {
  const pages = Array.from({ length: 16 }, (_, index) => ({ tools: [], nextCursor: String(index) }))
  await assert.rejects(discoverMcp(fake(hello, ...pages).rpc), /16 页/)
  const tools = Array.from({ length: 513 }, (_, index) => ({ ...find, name: 'tool' + index }))
  await assert.rejects(discoverMcp(fake(hello, { tools }).rpc), /512 项/)
})

await test('MCP 工具列表拒绝危险名称、无效输入定义、重名和循环游标', async () => {
  for (const tool of [null, { name: 'bad' }, { ...find, name: 'bad\u001b[2J' }, { ...find, inputSchema: { type: 'string' } }]) {
    await assert.rejects(discoverMcp(fake(hello, { tools: [tool] }).rpc))
  }
  const page = { tools: [find], nextCursor: 'loop' }
  for (const next of [{ tools: [find] }, { tools: [], nextCursor: 'loop' }, { tools: [], nextCursor: 3 }]) {
    await assert.rejects(discoverMcp(fake(hello, page, next).rpc))
  }
})
