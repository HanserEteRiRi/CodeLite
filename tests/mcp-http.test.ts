import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { openHttp } from '../src/mcp-http.ts'

const bounded = { timeout: 6000 }
const authorization = 'Bearer synthetic-secret'
const init = { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }
const params = { protocolVersion: init.protocolVersion, capabilities: {}, clientInfo: init.serverInfo }

type Received = {
  verb: string | undefined
  headers: IncomingHttpHeaders
  message: { id?: number | string, method?: string, jsonrpc?: string }
}

async function fixture(
  t: TestContext,
  respond: (request: Received, response: ServerResponse) => void,
  options: { signal?: AbortSignal, timeoutMs?: number } = {},
) {
  const received: Received[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      const request = { verb: req.method, headers: req.headers, message: JSON.parse(body || '{}') as Received['message'] }
      received.push(request)
      respond(request, res)
    })
  })
  server.setTimeout(3000)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const client = openHttp({
    url: `http://127.0.0.1:${address.port}/mcp`, headers: { Authorization: authorization },
    timeoutMs: 2000, ...options,
  })
  t.after(() => client.close())
  return { client, received }
}

await test('HTTP 初始化后复用认证、版本和会话，接受 202 与 SSE，关闭时只删除一次', bounded, async t => {
  const { client, received } = await fixture(t, ({ verb, message }, res) => {
    const reply = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: message.id, result })
    if (verb === 'DELETE') res.writeHead(405).end()
    else if (message.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'MCP-Session-Id': 'session-1' }).end(reply(init))
    } else if (message.method === 'notifications/initialized') res.writeHead(202).end()
    else res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${reply({ tools: [] })}\n\n`)
  })
  assert.deepEqual(await client.request('initialize', params), init)
  await client.notify('notifications/initialized')
  assert.deepEqual(await client.request('tools/list', {}), { tools: [] })
  await client.close()
  await client.close()
  assert.deepEqual(received.map(r => [r.verb, r.message.method]), [
    ['POST', 'initialize'], ['POST', 'notifications/initialized'], ['POST', 'tools/list'], ['DELETE', undefined],
  ])
  for (const [i, { headers, message, verb }] of received.entries()) {
    assert.equal(headers.authorization, authorization)
    assert.equal(headers['mcp-session-id'], i ? 'session-1' : undefined)
    if (i) assert.equal(headers['mcp-protocol-version'], init.protocolVersion)
    if (verb === 'POST') {
      assert.match(headers.accept ?? '', /application\/json/)
      assert.match(headers.accept ?? '', /text\/event-stream/)
      assert.match(headers['content-type'] ?? '', /^application\/json/)
      assert.equal(message.jsonrpc, '2.0')
      assert.equal('id' in message, i !== 1)
    }
  }
})

await test('HTTP 鉴权失败、重定向和服务错误均不重试、不跟随、不回显凭据', bounded, async t => {
  for (const status of [401, 403, 307, 500]) {
    const { client, received } = await fixture(t, ({ headers }, res) => {
      res.writeHead(status, { Location: '/redirect' }).end(headers.authorization)
    })
    await assert.rejects(client.request('initialize', params), error => {
      assert.doesNotMatch(String(error), /synthetic-secret/)
      return true
    })
    assert.equal(received.length, 1)
  }
})

for (const { name, result, session } of [
  { name: '不支持的协议版本', result: { ...init, protocolVersion: 'invalid' }, session: undefined },
  { name: '含空格的会话标识', result: init, session: 'bad session' },
]) {
  await test(`HTTP 初始化拒绝${name}`, bounded, async t => {
    const { client } = await fixture(t, ({ message }, res) => {
      if (session) res.setHeader('MCP-Session-Id', session)
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    })
    await assert.rejects(client.request('initialize', params))
  })
}

await test('HTTP 等待响应超时后断开', bounded, async t => {
  const { client } = await fixture(t, () => {}, { timeoutMs: 150 })
  await assert.rejects(client.request('initialize', params))
  assert.ok(client.signal.aborted)
})

await test('HTTP 收到外部中断时停止等待未结束的 SSE', bounded, async t => {
  const controller = new AbortController()
  const { client } = await fixture(t, (_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': waiting\n\n')
    controller.abort()
  }, { signal: controller.signal })
  await assert.rejects(client.request('initialize', params))
  assert.ok(controller.signal.aborted && client.signal.aborted)
})

await test('HTTP 会话失效后停止使用旧连接，不重放调用或发送清理请求', bounded, async t => {
  const { client, received } = await fixture(t, ({ message }, res) => {
    if (message.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'temporary' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: init }))
    } else res.writeHead(404).end()
  })
  await client.request('initialize', params)
  await assert.rejects(client.request('tools/call', {}), /已失效/)
  await assert.rejects(client.request('tools/call', {}), /已失效/)
  await client.close()
  assert.deepEqual(received.map(item => item.message.method), ['initialize', 'tools/call'])
})
