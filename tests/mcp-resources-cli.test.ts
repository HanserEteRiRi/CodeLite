import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const uri = 'docs://notes/second'
const handshake = ['start', 'initialize', 'notifications/initialized']
const discovery = [...handshake, 'resources/list', 'resources/list:next']

const fixture = String.raw`
  const mark = event => require('node:fs').appendFileSync('trace', JSON.stringify(event) + '\n')
  const lines = require('node:readline').createInterface({ input: process.stdin })
  mark('start')
  lines.on('line', line => {
    const { id, method, params } = JSON.parse(line)
    mark(method === 'resources/read' ? { method, params } :
      method === 'resources/list' && params?.cursor ? method + ':' + params.cursor : method)
    if (method === 'notifications/initialized') return
    let result = {}
    if (method === 'initialize') {
      const capabilities = process.argv[2] === 'none' ? { tools: {} } : { tools: {}, resources: {} }
      result = { protocolVersion: params.protocolVersion, capabilities, serverInfo: { name: 'fixture', version: '1' } }
    } else if (method === 'resources/list') {
      result = params?.cursor
        ? { resources: [{ name: '第二篇', uri: 'docs://notes/second' }] }
        : { resources: [{ name: '第一篇', uri: 'docs://notes/first', description: 'hidden-description' }], nextCursor: 'next' }
    } else if (method === 'resources/read') {
      result = { contents: [
        { uri: params.uri, text: '笔记原文 ' + process.env.KEY },
        { uri: params.uri, blob: 'aGlkZGVuLWJsb2I=' },
      ] }
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  lines.on('close', () => mark('closed'))
`

function run(t: TestContext, args: string[], input: string, status = 0, mode = 'normal') {
  const base = mkdtempSync(join(tmpdir(), 'codelite-resources-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'project')
  const home = join(base, 'home')
  mkdirSync(cwd)
  mkdirSync(home)
  const root = args.includes('--project') ? cwd : home
  mkdirSync(join(root, '.code-lite'))
  writeFileSync(join(cwd, 'server.cjs'), fixture)
  const server = {
    name: 'docs', transport: 'stdio', command: process.execPath,
    args: ['./server.cjs', mode], env: { KEY: '${SOURCE}' },
  }
  writeFileSync(join(root, '.code-lite', 'mcp.json'), JSON.stringify({ version: 1, servers: [server] }))
  const env = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, SOURCE: 'fixture-only' }
  const result = spawnSync(process.execPath, [entry, 'mcp', ...args], {
    cwd, env, input, timeout: 6000, encoding: 'utf8',
  })
  assert.ifError(result.error)
  const output = result.stdout + result.stderr
  assert.equal(result.status, status, output)
  assert.doesNotMatch(output, /fixture-only|hidden-description|aGlkZGVuLWJsb2I=|hidden-blob/)
  const trace = join(cwd, 'trace')
  const events = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as unknown) : []
  return { output, events }
}

await test('mcp resources 拒绝启动时不运行服务，批准后只分页列出项目资源', t => {
  const args = ['resources', 'docs', '--project']
  assert.deepEqual(run(t, args, 'n\n').events, [])
  const { output, events } = run(t, args, 'y\n')
  assert.deepEqual(events, [...discovery, 'closed'])
  assert.equal(output.match(/\[y\/N\]/g)?.length, 1)
  for (const value of ['第一篇', 'docs://notes/first', '第二篇', uri]) assert.ok(output.includes(value), output)
})

await test('mcp read 二次批准后按第二页 URI 读取，显示脱敏原文并略过二进制内容', t => {
  const { output, events } = run(t, ['read', 'docs', uri], 'y\ny\n')
  assert.deepEqual(events, [...discovery, { method: 'resources/read', params: { uri } }, 'closed'])
  assert.match(output, /笔记原文/)
  assert.match(output, /笔记原文 …/)
  assert.match(output, /已省略 1 个非文本内容块/)
})

await test('mcp read 二次拒绝或输入结束时关闭服务，不读取资源', t => {
  for (const input of ['y\nn\n', 'y\n']) {
    const { output, events } = run(t, ['read', 'docs', uri, '--project'], input)
    assert.deepEqual(events, [...discovery, 'closed'])
    assert.ok(output.includes(uri), output)
    assert.equal(output.match(/\[y\/N\]/g)?.length, 2)
  }
})

await test('mcp read 不读取本次目录未列出的 URI', t => {
  const { events } = run(t, ['read', 'docs', 'docs://notes/missing'], 'y\ny\n', 1)
  assert.deepEqual(events, [...discovery, 'closed'])
})

await test('mcp resources 未声明资源能力时显示空目录，握手后直接关闭', t => {
  const { output, events } = run(t, ['resources', 'docs'], 'y\n', 0, 'none')
  assert.deepEqual(events, [...handshake, 'closed'])
  assert.match(output, /0 个资源/)
})
