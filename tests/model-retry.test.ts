import assert from 'node:assert/strict'
import { test } from 'node:test'
import { modelFetch } from '../src/model-retry.ts'

const url = new URL('https://example.invalid/messages')
const init: RequestInit = {
  method: 'post', headers: { authorization: 'fixture-only' }, redirect: 'manual',
  body: '{"stream":true}', signal: new AbortController().signal,
}
const noRetry = () => assert.fail('不应重试')

function failure(status: number, delay = '0') {
  return new Response('error', { status, headers: { 'Retry-After': delay } })
}

await test('只重发指定状态，保留请求参数并取消中间错误正文，诊断只含状态、次数与等待时间', async () => {
  for (const status of [429, 500, 502, 503, 504, 529]) {
    const original = failure(status)
    const diagnostics: number[][] = []
    let calls = 0
    const request = modelFetch({
      maxRetries: 3, onRetry: (...args) => diagnostics.push(args),
    }, (input, options) => {
      assert.equal(input, url)
      assert.equal(options, init)
      return Promise.resolve(++calls === 1 ? original : new Response('ok'))
    })
    assert.equal(await (await request(url, init)).text(), 'ok')
    assert.equal(calls, 2)
    assert.equal(original.bodyUsed, true)
    assert.deepEqual(diagnostics, [[status, 1, 0]])
  }
})

await test('重试上限为 0 到 3 次，关闭时保留原始错误', async () => {
  for (const maxRetries of [-1, 1.5, 4, NaN, Infinity]) {
    assert.throws(() => modelFetch({ maxRetries, onRetry: noRetry }), RangeError)
  }
  const original = failure(429)
  const request = modelFetch({ maxRetries: 0, onRetry: noRetry }, () => Promise.resolve(original))
  assert.equal(await request(url, init), original)
  assert.equal(await original.text(), 'error')
})

await test('缺失或无效的 Retry-After 使用指数退避和抖动，耗尽后返回最后一个响应', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const last = failure(503)
  const request = modelFetch({
    maxRetries: 3,
    onRetry(status, attempt, delayMs) {
      assert.equal(status, 503)
      assert.equal(attempt, calls)
      const base = 500 * 2 ** (attempt - 1)
      assert.ok(delayMs >= base && delayMs < base + 100)
      queueMicrotask(() => t.mock.timers.tick(delayMs))
    },
  }, () => {
    calls++
    if (calls === 4) return Promise.resolve(last)
    return Promise.resolve(calls === 1 ? new Response(null, { status: 503 }) : failure(503, '-1'))
  })
  assert.equal(await request(url, init), last)
  assert.equal(last.bodyUsed, false)
  assert.equal(calls, 4)
})

await test('Retry-After 解析秒数和日期，最长等待 10 秒，超出时不缩短等待', async t => {
  const now = Date.UTC(2026, 11, 27)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  for (const [header, expected] of [
    [new Date(now + 2000).toUTCString(), 2000], ['10', 10_000],
    [new Date(now).toUTCString(), 0],
  ] as const) {
    let calls = 0
    const request = modelFetch({
      maxRetries: 1,
      onRetry(_status, _attempt, delayMs) {
        assert.equal(delayMs, expected)
        queueMicrotask(() => t.mock.timers.tick(Math.max(1, delayMs)))
      },
    }, () => Promise.resolve(++calls === 1 ? failure(429, header) : new Response()))
    assert.equal((await request(url, init)).status, 200)
  }
  for (const header of ['11', new Date(Date.now() + 11_000).toUTCString()]) {
    const original = failure(429, header)
    const request = modelFetch({ maxRetries: 3, onRetry: noRetry }, () => Promise.resolve(original))
    assert.equal(await request(url, init), original)
    assert.equal(original.bodyUsed, false)
  }
})

await test('不重试成功流、重定向、认证、其他状态、网络异常或不支持的请求体', async () => {
  const policy = { maxRetries: 3, onRetry: noRetry }
  for (const status of [200, 302, 400, 401, 403, 408, 409, 501, 505]) {
    const original = failure(status)
    const request = modelFetch(policy, () => Promise.resolve(original))
    assert.equal(await request(url, init), original)
    assert.equal(original.bodyUsed, false)
  }
  const original = failure(503)
  const request = modelFetch(policy, () => Promise.resolve(original))
  assert.equal(await request(new Request(url), init), original)
  assert.equal(await request(url, { ...init, body: new ReadableStream() }), original)
  assert.equal(await request(url, { ...init, method: 'PUT' }), original)
  const network = new Error('offline')
  const disconnected = modelFetch(policy, () => Promise.reject(network))
  await assert.rejects(disconnected(url, init), network)
})

await test('预取消不发送，等待期间取消立即退出且不重发', async () => {
  const controller = new AbortController()
  let calls = 0
  const request = modelFetch({
    maxRetries: 3, onRetry: () => queueMicrotask(() => controller.abort()),
  }, () => {
    calls++
    return Promise.resolve(failure(429, '10'))
  })
  for (let i = 0; i < 2; i++) {
    await assert.rejects(request(url, { ...init, signal: controller.signal }), { name: 'AbortError' })
    assert.equal(calls, 1)
  }
})
