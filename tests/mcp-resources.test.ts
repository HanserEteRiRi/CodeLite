import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listMcpResources, McpResourceError, readMcpResource } from '../src/mcp-resources.ts'

const uri = 'docs://Example/a%2Fb?view=raw#A'
const entry = { uri, name: '说明', description: '第一行\n第二行', mimeType: 'text/plain' }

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

await test('分页只发送 resources/list，保留原始 URI 和选定元数据', async () => {
  const file = { uri: 'file:///C:/doc.txt', name: '说明' }
  const rpc = fake({ resources: [{ ...entry, size: 99 }], nextCursor: 'a+b=' }, { resources: [file] })
  assert.deepEqual(await listMcpResources(rpc), [entry, file])
  assert.deepEqual(rpc.calls, [
    { method: 'resources/list', params: {} },
    { method: 'resources/list', params: { cursor: 'a+b=' } },
  ])
})

await test('资源列表拒绝重复 URI、循环游标和超限分页', async () => {
  const first = { resources: [entry], nextCursor: 'next' }
  for (const page of [{ resources: [entry] }, { resources: [], nextCursor: 'next' }, { resources: [], nextCursor: 1 }]) {
    await assert.rejects(listMcpResources(fake(first, page)), McpResourceError)
  }
  const rpc = fake(...Array.from({ length: 16 }, (_, i) => ({ resources: [], nextCursor: String(i) })))
  await assert.rejects(listMcpResources(rpc), /16 页/)
  assert.equal(rpc.calls.length, 16)
  const resources = Array.from({ length: 512 }, (_, i) => ({ name: '说明', uri: 'urn:doc:' + i }))
  assert.equal((await listMcpResources(fake({ resources }))).length, 512)
  await assert.rejects(listMcpResources(fake(first, { resources })), /512 项/)
})

await test('资源列表拒绝畸形响应和无效元数据', async () => {
  for (const response of [null, {}, { resources: {} }, { resources: [null] }]) {
    await assert.rejects(listMcpResources(fake(response)), McpResourceError)
  }
  for (const patch of [{ name: ' ' }, { name: 1 }, { name: 'a'.repeat(513) }, { description: null },
    { description: 'a'.repeat(8193) }, { mimeType: false }, { mimeType: 'a'.repeat(300) }]) {
    await assert.rejects(listMcpResources(fake({ resources: [{ ...entry, ...patch }] })), McpResourceError)
  }
})

await test('拒绝非法 URI，不发送读取请求或回显凭据', async () => {
  for (const invalid of ['a/b', 'docs://user:SECRET@host', 'file:///a b', 'urn:b\n', 'docs://a/\u0085',
    'docs://a/%xx', 'https://[', 'docs://a/\\x', 'urn:' + 'x'.repeat(8193)]) {
    const rpc = fake({ resources: [{ ...entry, uri: invalid }] })
    await assert.rejects(listMcpResources(rpc), McpResourceError)
    await assert.rejects(readMcpResource(rpc, invalid), error =>
      error instanceof McpResourceError && !error.message.includes('SECRET'))
    assert.equal(rpc.calls.length, 1)
  }
})

await test('读取只发送原 URI，按序保留文本并统计略过的二进制内容', async () => {
  const rpc = fake({ contents: [{ uri, text: '' }, { uri, blob: 'YQ==' }, { uri, text: '内容', mimeType: 'text/plain' }] })
  assert.deepEqual(await readMcpResource(rpc, uri), { text: ['', '内容'], omitted: 1 })
  assert.deepEqual(rpc.calls, [{ method: 'resources/read', params: { uri } }])
})

await test('读取逐项核对 URI 和内容结构，后续块异常也拒绝整个响应', async () => {
  for (const response of [null, {}, { contents: {} }]) {
    await assert.rejects(readMcpResource(fake(response), uri), McpResourceError)
  }
  for (const block of [null, {}, { uri }, { uri, text: 3 }, { uri, blob: null }, { uri, text: '', blob: '' },
    { uri, text: '', mimeType: 1 }, { uri: uri.toLowerCase(), text: 'SECRET' }, { uri: 'urn:other', blob: '' }]) {
    await assert.rejects(readMcpResource(fake({ contents: [{ uri, text: 'ok' }, block] }), uri), McpResourceError)
  }
})
