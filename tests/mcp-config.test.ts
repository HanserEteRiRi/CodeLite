import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseArgs } from '../src/cli.ts'
import { parseMcpCommand, parseMcpConfig } from '../src/mcp-config.ts'

const token = '${DOCS_TOKEN}'
const remote = { name: 'docs', transport: 'http', url: 'https://example.com/mcp', headers: {} }

await test('mcp prompts 和 get 限定服务范围，模板参数只接受一个字符串映射', () => {
  assert.deepEqual(parseMcpCommand(['prompts', 'docs', '--project']), { action: 'prompts', name: 'docs', project: true })
  const get = ['get', 'docs', 'review']
  assert.deepEqual(parseMcpCommand(get), { action: 'get', name: 'docs', prompt: 'review', input: {}, project: false })
  assert.deepEqual(parseMcpCommand([...get, '{"file":"a.ts"}', '--project']), {
    action: 'get', name: 'docs', prompt: 'review', input: { file: 'a.ts' }, project: true,
  })
  for (const args of [['prompts'], ['prompts', 'docs', 'extra'], ['get', 'docs'], ['get', 'docs', '--project'],
    [...get, '[]'], [...get, '{"file":1}'], [...get, '{}', '{}'], [...get, '--project', '{}'],
    [...get, JSON.stringify({ text: '中'.repeat(12000) })]]) {
    assert.equal(parseArgs(['mcp', ...args]), 'invalid-mcp')
  }
})

await test('MCP 目录和读取命令保留资源 URI，只允许一个服务和末尾的作用域选项', () => {
  const uri = 'docs://guide/start#section'
  assert.deepEqual(parseMcpCommand(['resources', 'docs']), { action: 'resources', name: 'docs', project: false })
  assert.deepEqual(parseMcpCommand(['read', 'docs', uri, '--project']), { action: 'read', name: 'docs', uri, project: true })
  for (const args of [['resources'], ['resources', 'docs', uri], ['read', 'docs'], ['read', 'docs', '--project'],
    ['read', 'docs', '../x'], ['read', 'docs', uri, uri], ['read', 'docs', 'https://user:pass@host/']]) {
    assert.equal(parseArgs(['mcp', ...args]), 'invalid-mcp')
  }
})

await test('mcp call 只接收单个 JSON 对象，无参数默认空对象', () => {
  const call = ['call', 'docs', 'docs.find']
  assert.deepEqual(parseMcpCommand(call), {
    action: 'call', name: 'docs', tool: 'docs.find', input: {}, project: false,
  })
  assert.deepEqual(parseMcpCommand([...call, '{"page":2}', '--project']), {
    action: 'call', name: 'docs', tool: 'docs.find', input: { page: 2 }, project: true,
  })
  for (const args of [['call', 'docs'], ['call', 'docs', 'bad/name'], [...call, 'null'], [...call, '[]'],
    [...call, '{"bad":1e999}'], [...call, '{"n":9007199254740993}'], [...call, '{'], [...call, '{}', '{}'],
    [...call, '--project', '--project'], [...call, JSON.stringify({ a: 'x'.repeat(32768) })]]) {
    assert.equal(parseArgs(['mcp', ...args]), 'invalid-mcp')
  }
})

await test('MCP 推断传输类型，命令分隔符之后的选项原样传递', () => {
  assert.deepEqual(parseMcpCommand([]), { action: 'list', project: false })
  assert.deepEqual(parseMcpCommand(['list', '--project']), { action: 'list', project: true })
  assert.deepEqual(parseMcpCommand(['add', 'docs', '--url', remote.url]), {
    action: 'add', project: false, server: remote,
  })
  assert.deepEqual(parseMcpCommand(['add', 'docs', '--protocol', 'http', '--header', 'Authorization=Bearer ' + token,
    '--project', '--url', remote.url]), {
    action: 'add', project: true, server: { ...remote, headers: { Authorization: 'Bearer ' + token } },
  })
  assert.deepEqual(parseMcpCommand(['add', 'local', '--env', 'ACCESS=' + token,
    '--', 'node', 'my server.js', '--url', 'option', '--project']), {
    action: 'add', project: false, server: {
      name: 'local', transport: 'stdio', command: 'node', args: ['my server.js', '--url', 'option', '--project'],
      env: { ACCESS: token },
    },
  })
  assert.deepEqual(parseMcpCommand(['remove', 'local', '--project']), { action: 'remove', project: true, name: 'local' })
  assert.deepEqual(parseMcpCommand(['tools', 'local']), { action: 'tools', project: false, name: 'local' })
  assert.deepEqual(parseMcpCommand(['tools', 'local', '--project']), { action: 'tools', project: true, name: 'local' })
})

await test('MCP 拒绝无效名称、混用传输、重复选项与明文凭据映射', () => {
  const http = ['--url', remote.url]
  for (const args of [
    ['list', '--all'], ['list', '--project', '--project'], ['add'], ['remove', 'x', '--url'],
    ['tools'], ['tools', '--project'], ['tools', 'x', '--all'], ['tools', 'x', '--project', '--project'],
    ['add', '../x', ...http], ['add', 'x\n', ...http], ['add', 'x', '--'], ['add', 'x', '--', ' '],
    ['add', 'x', ...http, '--', 'node'], ['add', 'x', ...http, ...http], ['add', 'x', '--protocol', 'stdio', ...http],
    ['add', 'x', '--protocol', 'http', '--', 'node'], ['add', 'x', '--protocol', 'other', ...http],
    ['add', 'x', '--env', 'KEY=private', '--', 'node'], ['add', 'x', '--header', 'X-Key=private', ...http],
    ['add', 'x', '--env', 'KEY=' + token, ...http], ['add', 'x', '--header', 'X=' + token, '--', 'node'],
    ['add', 'x', '--header', 'X=' + token, '--header', 'x=' + token, ...http],
    ['add', 'x', '--env', 'X=' + token, '--env', 'X=' + token, '--', 'node'],
  ]) assert.equal(parseArgs(['mcp', ...args]), 'invalid-mcp', JSON.stringify(args))
})

await test('MCP 本地配置与命令行共用传输和 URL 校验，拒绝未知字段与同名项', () => {
  const read = (...servers: unknown[]) => parseMcpConfig({ version: 1, servers })
  for (const url of ['http://127.0.0.1:3000/mcp', 'http://localhost', 'http://[::1]:4000/mcp', remote.url]) {
    assert.ok(read({ ...remote, url }))
    assert.equal(parseArgs(['mcp', 'add', 'docs', '--url', url]), 'mcp')
  }
  for (const url of ['file:///tmp/a', 'http://example.org', 'https://u:p@example.org', 'https://example.org/?token=abc',
    'https://example.org/#frag', 'http://localhost.example.com', 'https://example.org/\npath']) {
    assert.equal(read({ ...remote, url }), undefined)
    assert.equal(parseArgs(['mcp', 'add', 'docs', '--url', url]), 'invalid-mcp')
  }
  for (const server of [null, [], {}, { ...remote, command: 'run' }, { ...remote, headers: { Auth: 'literal' } },
    { ...remote, headers: { 'Bad\nName': token } }, { ...remote, headers: { Host: token } },
    { ...remote, headers: { X: token, x: token } }, { ...remote, transport: 'unknown' },
    { name: 'local', transport: 'stdio', command: 'node', args: [null], env: {} },
  ]) assert.equal(read(server), undefined)
  assert.equal(read(remote, remote), undefined)
  assert.equal(parseMcpConfig({ version: 2, servers: [] }), undefined)
  assert.equal(parseMcpConfig({ version: 1, servers: [], extra: true }), undefined)
})
