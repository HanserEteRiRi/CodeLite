import assert from 'node:assert/strict'
import { ReadableStream } from 'node:stream/web'
import { test } from 'node:test'
import { McpHttpError, readHttpResult } from '../src/mcp-http-response.ts'

const json = { headers: { 'Content-Type': 'Application/JSON; charset=UTF-8' } }
const sse = { headers: { 'Content-Type': 'Text/Event-Stream; Charset=utf-8' } }
const reply = '{"jsonrpc":"2.0","id":1,"result":null}'
const limit = 1024 * 1024

void test('HTTP JSON 按字节限制响应，允许恰好 1 MiB 和 null 结果', async () => {
  const text = reply.padEnd(limit)
  const response = new Response(text, json)
  assert.equal(await readHttpResult(response, 1), null)
  assert.equal(response.body?.locked, false)
  await assert.rejects(readHttpResult(new Response(text + ' ', json), 1), /1 MiB/)
})

void test('SSE 逐字节拆分，跳过空事件和通知，匹配后立即取消仍打开的流', { timeout: 2000 }, async () => {
  let cancelled = false
  const text = '\uFEFF: keepalive\r\n\r\ndata:\n\nid: 2\r\r' +
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\r' +
    'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata:"id":1,"result":"成功"}\r\n\r\n'
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of Buffer.from(text)) controller.enqueue(Uint8Array.of(byte))
    },
    cancel() {
      cancelled = true
      return new Promise<void>(() => {})
    },
  })
  assert.equal(await readHttpResult(new Response(stream, sse), 1), '成功')
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
})

void test('SSE 累计计算注释字节，超限和格式错误时取消流', async () => {
  for (const chunks of [[':'.padEnd(limit, ' ') + '\n'], [':'.padEnd(limit - 1) + '\n', 'a'], ['data: secret\n\n']]) {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
      },
      cancel() { cancelled = true },
    })
    await assert.rejects(readHttpResult(new Response(stream, sse), 1), McpHttpError)
    assert.equal(cancelled, true)
    assert.equal(stream.locked, false)
  }
})

void test('HTTP 拒绝错误协议、请求、异常通知和未完成事件，错误不包含远端内容', async () => {
  const responses = [
    new Response(null, json), new Response(reply), new Response('secret', json),
    new Response('data: ' + reply + '\n', sse),
    new Response(Buffer.concat([Buffer.from(': '), Buffer.of(255), Buffer.from('\ndata:' + reply + '\n\n')]), sse),
    new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('secret')) } }), json),
    ...[
      { id: 1, jsonrpc: '1.0', result: {} }, { id: 2, result: {} }, { id: '1', result: {} },
      { id: 1 }, { id: 1, result: {}, error: {} }, { id: 1, error: { code: -1, message: 'secret' } },
      { id: 1, error: { code: 'secret' } }, { id: 2, method: 'ping' },
      { method: 'secret', params: 42 }, { method: 'secret', result: {} },
    ].map(fields => new Response('data:' + JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n\ndata:' + reply + '\n\n', sse)),
  ]
  for (const response of responses) {
    await assert.rejects(readHttpResult(response, 1), (error: unknown) =>
      error instanceof McpHttpError && !error.message.includes('secret'))
    assert.equal(response.body?.locked ?? false, false)
  }
})
