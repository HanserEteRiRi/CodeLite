import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAgentMcp } from '../src/mcp-agent.ts'

await test('MCP 状态按可用目录计数，查询不发请求，区分请求失败、恢复和会话失效', async t => {
  const original = process.cwd()
  const root = await mkdtemp(join(tmpdir(), 'codelite-mcp-status-'))
  t.after(async () => {
    process.chdir(original)
    await rm(root, { recursive: true, force: true })
  })
  process.chdir(root)
  const requests: string[] = []
  const secret = 'private-session'
  let status = 401
  const server = createServer((req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end()
    let body = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      const { method, id } = JSON.parse(body) as { method: string, id: number }
      requests.push(method)
      let result: object
      if (method === 'initialize') {
        res.setHeader('Mcp-Session-Id', secret)
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'fixture', version: '1' } }
      } else if (method === 'notifications/initialized') return res.writeHead(202).end()
      else if (method === 'tools/list') result = { tools: [
        { name: 'find', inputSchema: { type: 'object' } },
        { name: 'hidden', description: secret, inputSchema: { type: 'object' } },
      ] }
      else if (method === 'resources/list') result = { resources: [
        { uri: 'docs:guide', name: 'guide' }, { uri: 'docs:secret', name: secret },
      ] }
      else if (method === 'prompts/list') result = { prompts: [{ name: 'review' }] }
      else {
        assert.equal(method, 'tools/call')
        if (status !== 200) return res.writeHead(status).end('private-error')
        result = { content: [{ type: 'text', text: 'private-result' }] }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/private-endpoint`
  await mkdir('.code-lite')
  await writeFile(join('.code-lite', 'mcp.json'), JSON.stringify({
    version: 1, servers: [{ name: 'docs', transport: 'http', url, headers: {} }],
  }))
  let confirmations = 0
  const mcp = await openAgentMcp([{ project: true, name: 'docs' }], {
    signal: new AbortController().signal, display() {},
    confirm() { confirmations++; return Promise.resolve(true) },
  })
  try {
    const current = () => {
      const output = mcp.status()
      assert.doesNotMatch(output, /private-|127\.0\.0\.1|docs:guide|review|hidden/)
      return output
    }
    assert.match(current(), /项目 docs · http · 已连接 · 工具 1 · 资源 1 · 模板 1/)
    assert.match(current(), /跳过 1 个工具/)
    assert.equal(confirmations, 1)
    assert.deepEqual(requests, ['initialize', 'notifications/initialized', 'tools/list', 'resources/list', 'prompts/list'])
    const tool = mcp.tools.find(item => item.name === 'mcp__docs__find')
    assert.ok(tool)
    await tool.execute({})
    assert.match(current(), /最近请求失败.*认证失败/)
    status = 200
    await tool.execute({})
    assert.doesNotMatch(current(), /最近请求失败|认证失败/)
    status = 404
    await tool.execute({})
    assert.match(current(), /已断开.*已失效/)
    assert.match(current(), /已连接 0\/1/)
    assert.equal(confirmations, 4)
    assert.equal(requests.length, 8)
  } finally {
    await mcp.close()
  }
})
