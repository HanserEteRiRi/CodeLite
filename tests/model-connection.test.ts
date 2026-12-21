import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { probeModel } from '../src/model-connection.ts'
import { anthropicProvider, openaiProvider } from '../src/model-provider.ts'

async function service(t: TestContext, respond: (response: ServerResponse) => void) {
  const headers = process.env.ANTHROPIC_CUSTOM_HEADERS
  delete process.env.ANTHROPIC_CUSTOM_HEADERS
  t.after(() => { if (headers !== undefined) process.env.ANTHROPIC_CUSTOM_HEADERS = headers })
  const server = createServer((req, res) => {
    req.resume()
    respond(res)
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { provider: anthropicProvider, baseURL: `http://127.0.0.1:${address.port}`, model: 'test-model', apiKey: 'test-key' }
}

for (const provider of [anthropicProvider, openaiProvider]) {
  await test(provider.label + ' 检测在响应流停滞时超时，等待响应时也能主动取消', { timeout: 10000 }, async t => {
    const started = Promise.withResolvers<void>()
    const config = await service(t, res => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': heartbeat\n\n')
      started.resolve()
    })
    const controller = new AbortController()
    const pending = probeModel({ ...config, provider }, controller.signal)
    await started.promise
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    const result = await probeModel({ ...config, provider }, new AbortController().signal, 250)
    assert.equal(result.ok, false)
    assert.match(result.reason, /超时/)
  })
}

await test('连接检测拒绝空白、工具请求和未正常结束的消息，接受达到上限的有效文本', async t => {
  let text = ' '
  let reason = 'end_turn'
  const config = await service(t, res => {
    function send(type: string, data: object) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    send('message_start', { message: {
      id: 'test', type: 'message', role: 'assistant', model: 'test-model', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
    } })
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
    send('content_block_stop', { index: 0 })
    send('message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 8 } })
    send('message_stop', {})
    res.end()
  })
  const signal = new AbortController().signal
  assert.equal((await probeModel(config, signal)).ok, false)
  text = 'private-reply'
  for (reason of ['tool_use', 'refusal', 'unknown']) assert.equal((await probeModel(config, signal)).ok, false)
  reason = 'max_tokens'
  const result = await probeModel(config, signal)
  assert.equal(result.ok, true)
  assert.equal(result.capped, true)
  assert.deepEqual(result.usage, { input: 5, output: 8 })
  assert.doesNotMatch(JSON.stringify(result), /private-reply|test-key/)
})
