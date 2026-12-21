import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const get = ['get', 'docs', 'review', '{"topic":"chapter"}']
const handshake = ['start', 'initialize', 'notifications/initialized']
const discovery = [...handshake, 'prompts/list', 'prompts/list:next']

const fixture = String.raw`
  const mark = event => require('node:fs').appendFileSync('trace', JSON.stringify(event) + '\n')
  const lines = require('node:readline').createInterface({ input: process.stdin })
  mark('start')
  lines.on('line', line => {
    const { id, method, params } = JSON.parse(line)
    mark(method === 'prompts/get' ? { method, params } :
      method === 'prompts/list' && params?.cursor ? method + ':' + params.cursor : method)
    if (method === 'notifications/initialized') return
    let result = {}
    if (method === 'initialize') {
      const capabilities = process.argv[2] === 'none' ? { resources: {}, tools: {} } : { resources: {}, tools: {}, prompts: {} }
      result = { protocolVersion: params.protocolVersion, capabilities, serverInfo: { name: 'fixture', version: '1' } }
    } else if (method === 'prompts/list') {
      result = params?.cursor
        ? { prompts: [{ name: 'review', arguments: [{ name: 'topic', required: true }, { name: 'tone' }] }] }
        : { prompts: [{ name: 'outline' }], nextCursor: 'next' }
    } else if (method === 'prompts/get') {
      result = { messages: [
        { role: 'user', content: { type: 'text', text: '审阅正文 ' + process.env.KEY } },
        { role: 'user', content: { type: 'image', mimeType: 'image/png', data: 'aGlkZGVuLWJsb2I=' } },
        { role: 'assistant', content: { type: 'text', text: '审阅回复' } },
      ] }
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  lines.on('close', () => mark('closed'))
`

function run(t: TestContext, args: string[], input: string, status = 0, mode = 'normal') {
  const base = mkdtempSync(join(tmpdir(), 'codelite-prompts-'))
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
  assert.doesNotMatch(output, /fixture-only|aGlkZGVuLWJsb2I=|hidden-blob/)
  const trace = join(cwd, 'trace')
  const events = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as unknown) : []
  return { output, events }
}

await test('mcp prompts 拒绝启动时不运行服务，批准后只分页列出项目模板', t => {
  const args = ['prompts', 'docs', '--project']
  assert.deepEqual(run(t, args, 'n\n').events, [])
  const { output, events } = run(t, args, 'y\n')
  assert.deepEqual(events, [...discovery, 'closed'])
  assert.equal(output.match(/\[y\/N\]/g)?.length, 1)
  for (const value of ['outline', 'review', 'topic', '必填', 'tone', '可选']) assert.ok(output.includes(value), output)
})

await test('mcp get 二次批准后获取第二页的模板，显示脱敏原文并略过二进制内容', t => {
  const { output, events } = run(t, get, 'y\ny\n')
  assert.deepEqual(events, [...discovery, { method: 'prompts/get', params: { name: 'review', arguments: { topic: 'chapter' } } }, 'closed'])
  assert.equal(output.match(/\[y\/N\]/g)?.length, 2)
  assert.match(output, /user[\s\S]*审阅正文[\s\S]*assistant[\s\S]*审阅回复/)
  assert.match(output, /已省略 1 个非文本内容块/)
})

await test('mcp get 无参数模板发送空对象，仍单独审批获取', t => {
  const { output, events } = run(t, ['get', 'docs', 'outline', '--project'], 'y\ny\n')
  assert.deepEqual(events, [...discovery, { method: 'prompts/get', params: { name: 'outline', arguments: {} } }, 'closed'])
  assert.match(output, /发送参数\s+\{\}/)
  assert.equal(output.match(/\[y\/N\]/g)?.length, 2)
})

await test('mcp get 二次拒绝或输入结束时关闭服务，不读取模板', t => {
  for (const input of ['y\nn\n', 'y\n']) {
    const { output, events } = run(t, [...get, '--project'], input)
    assert.deepEqual(events, [...discovery, 'closed'])
    assert.ok(output.includes('review'), output)
    assert.equal(output.match(/\[y\/N\]/g)?.length, 2)
  }
})

await test('mcp get 拒绝目录外模板、缺少必填参数与未知参数', t => {
  for (const args of [['missing'], ['review'], ['review', '{"topic":"chapter","extra":"value"}'],
    ['review', '{"topic":"fixture-only"}']]) {
    const { events } = run(t, ['get', 'docs', ...args], 'y\ny\n', 1)
    assert.deepEqual(events, [...discovery, 'closed'])
  }
})

await test('mcp prompts 未声明模板能力时显示空目录，握手后直接关闭', t => {
  const { output, events } = run(t, ['prompts', 'docs'], 'y\n', 0, 'none')
  assert.deepEqual(events, [...handshake, 'closed'])
  assert.match(output, /0 个|暂无|没有/)
})
