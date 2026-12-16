import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openStdio } from '../src/mcp-stdio.ts'

async function withServer(
  handler: string,
  run: (client: ReturnType<typeof openStdio>) => Promise<void>,
  options: { signal?: AbortSignal, timeoutMs?: number } = {},
) {
  const script = `
    const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
    const lines = require('node:readline').createInterface({ input: process.stdin })
    const received = []
    lines.on('line', line => {
      const message = JSON.parse(line)
      const { id } = message
      received.push(message)
      ${handler}
    })
  `
  const client = openStdio({
    executable: process.execPath, args: ['-e', script], cwd: process.cwd(), env: {},
    timeoutMs: 3000, ...options,
  })
  try {
    await run(client)
  } finally {
    await client.close()
  }
}

const bounded = { timeout: 6000 }

await test('stdio 对服务发起的 ping 和不支持的方法按原 id 应答', bounded, async () => {
  await withServer(`
    if (message.method === 'check') {
      send({ id: 'p', method: 'ping' })
      send({ id: 'other', method: 'unexpected' })
    }
    if (received.length === 3) send({ id: received[0].id, result: received.slice(1) })
  `, async client => {
    assert.deepEqual(await client.request('check', {}), [
      { jsonrpc: '2.0', id: 'p', result: {} },
      { jsonrpc: '2.0', id: 'other', error: { code: -32601, message: 'Method not found' } },
    ])
  })
})

await test('stdio 输入关闭后仍驻留的服务会被终止', bounded, async () => {
  await withServer(`
    setInterval(() => {}, 1000)
    process.on('SIGTERM', () => {})
    send({ id, result: process.pid })
  `, async client => {
    const pid = await client.request('pid', {})
    assert.ok(typeof pid === 'number' && pid > 0)
    await client.close()
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
})

await test('stdio 通知不分配 id，按数字 id 匹配乱序响应并忽略服务通知', bounded, async () => {
  await withServer(`
    if (received.length === 3) {
      send({ method: 'notifications/tools/list_changed' })
      send({ id, result: received[0] })
      send({ id: received[1].id, result: received.slice(1) })
    }
  `, async client => {
    client.notify('notifications/initialized', {})
    const [requests, notification] = await Promise.all([
      client.request('first', { page: 1 }), client.request('second', {}),
    ])
    assert.deepEqual(notification, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    assert.ok(Array.isArray(requests))
    const ids = requests.map((request: { id: unknown }) => request.id)
    assert.ok(ids.every(Number.isInteger))
    assert.notEqual(ids[0], ids[1])
    assert.deepEqual(requests, [
      { jsonrpc: '2.0', method: 'first', params: { page: 1 }, id: ids[0] },
      { jsonrpc: '2.0', method: 'second', params: {}, id: ids[1] },
    ])
  })
})

await test('stdio 跨数据块还原 UTF-8 字符并接受 CRLF', bounded, async () => {
  await withServer(String.raw`
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: '雪' }) + '\r\n')
    const cut = bytes.indexOf('雪') + 1
    process.stdout.write(bytes.subarray(0, cut))
    setTimeout(() => process.stdout.write(bytes.subarray(cut)), 30)
  `, async client => {
    assert.equal(await client.request('read', {}), '雪')
  })
})

for (const [name, handler, expected] of [
  ['远端错误', "send({ id, error: { code: -32000, message: 'PRIVATE' } })", /请求错误/],
  ['无效 JSON', "console.log('PRIVATE')", /格式无效/],
  ['未发送的请求 ID', 'send({ id: id + 1, result: {} })', /格式无效/],
  ['超过 1 MiB 的响应', "send({ id, result: 'PRIVATE' + '雪'.repeat(360000) })", /超过/],
  ['进程提前退出', 'process.exit(2)', /连接已关闭/],
  ['请求超时', '', /超时/],
] as const) {
  await test(`stdio 拒绝${name}且不泄露服务原文`, bounded, async () => {
    await withServer(`console.error('PRIVATE'); ${handler}`, async client => {
      await assert.rejects(client.request('read', {}), (error: Error) => {
        assert.match(error.message, expected)
        assert.doesNotMatch(error.message, /PRIVATE/)
        return true
      })
    }, name === '请求超时' ? { timeoutMs: 80 } : {})
  })
}

await test('stdio 审批等待不占用发现时限，调用有单独的超时', bounded, async () => {
  await withServer("if (message.method === 'ready') send({ id, result: true })", async client => {
    await client.request('ready', {})
    client.setDeadline(20)
    client.setDeadline()
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(client.signal.aborted, false)
    client.setDeadline(60)
    await assert.rejects(client.request('tools/call', {}), /超时/)
    assert.equal(client.signal.aborted, true)
  })
})

await test('stdio 取消时拒绝所有待处理请求，重复关闭后子进程已退出', bounded, async () => {
  const controller = new AbortController()
  await withServer("if (message.method === 'pid') send({ id, result: process.pid })", async client => {
    const pid = await client.request('pid', {})
    assert.ok(typeof pid === 'number' && pid > 0)
    const pending = ['first', 'second'].map(method => assert.rejects(client.request(method, {}), /取消/))
    controller.abort()
    await Promise.all(pending)
    await client.close()
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }, { signal: controller.signal })
})
