import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const fixture = String.raw`
  const lines = require('node:readline').createInterface({ input: process.stdin })
  const mark = value => require('node:fs').appendFileSync('trace', JSON.stringify(value) + '\n')
  mark(process.argv[2])
  const key = process.env.KEY
  if (key !== 'fixture-secret' || process.env.SOURCE || process.env.ANTHROPIC_API_KEY) process.exit(1)
  const schema = {
    type: 'object', properties: { query: { type: 'string' } },
    required: ['query'], additionalProperties: false,
  }
  lines.on('line', line => {
    const { id, method, params } = JSON.parse(line)
    mark(method === 'tools/call' ? params : method)
    if (method === 'notifications/initialized') return
    const reply = { jsonrpc: '2.0', id }
    if (method === 'initialize') {
      reply.result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' } }
    } else if (method === 'tools/list') {
      reply.result = { tools: [
        { name: 'find', inputSchema: schema, outputSchema: schema },
        { name: 'ping', inputSchema: { type: 'object' } },
      ] }
    } else {
      const mode = params.arguments.query
      if (mode === 'rpc') reply.error = { code: -32603, message: key }
      else reply.result = {
        content: [{ type: 'text', text: 'text-result\x1b[31m ' + key }],
        structuredContent: { query: mode === 'invalid' ? 42 : 'structured-result ' + key },
        isError: mode === 'error',
      }
    }
    console.log(JSON.stringify(reply))
  })
  lines.on('close', () => mark('closed'))
`

const discovery = ['initialize', 'notifications/initialized', 'tools/list']
function workspace(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'codelite-mcp-call-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'project')
  const home = join(base, 'home')
  const trace = join(cwd, 'trace')
  writeFileSync(join(base, 'server.cjs'), fixture)
  for (const root of [home, cwd]) {
    mkdirSync(join(root, '.code-lite'), { recursive: true })
    const server = {
      name: 'docs', transport: 'stdio', command: 'node', env: { KEY: '${SOURCE}' },
      args: [join(base, 'server.cjs'), root === home ? 'user' : 'project'],
    }
    writeFileSync(join(root, '.code-lite', 'mcp.json'), JSON.stringify({ version: 1, servers: [server] }))
  }
  const env = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    SOURCE: 'fixture-secret', ANTHROPIC_API_KEY: 'model-secret' }
  return { cwd, env, trace, script: join(base, 'server.cjs') }
}

function setup(t: TestContext) {
  const { cwd, env, trace } = workspace(t)
  return (args: string[], status: number, input = 'y\ny\n') => {
    rmSync(trace, { force: true })
    const result = spawnSync(process.execPath, [entry, 'mcp', 'call', 'docs', ...args],
      { cwd, env, timeout: 6000, input, encoding: 'utf8' })
    assert.ifError(result.error)
    const output = result.stdout + result.stderr
    assert.equal(result.status, status, output)
    assert.doesNotMatch(output, /fixture-secret|model-secret/)
    assert.ok(!output.includes('\x1b'))
    const events = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as unknown) : []
    return { events, output }
  }
}

await test('mcp call 默认使用用户配置和空对象，项目调用准确传参并展示两种结果', t => {
  const run = setup(t)
  assert.deepEqual(run(['ping'], 0).events, ['user', ...discovery, { name: 'ping', arguments: {} }, 'closed'])
  const args = { query: '查 找' }
  const { events, output } = run(['find', JSON.stringify(args), '--project'], 0)
  assert.deepEqual(events, ['project', ...discovery, { name: 'find', arguments: args }, 'closed'])
  assert.match(output, /text-result/)
  assert.match(output, /structured-result/)
})

await test('mcp call 任一步拒绝或输入结束都不调用，首次拒绝不启动', t => {
  const run = setup(t)
  for (const input of ['', 'n\ny\n']) assert.deepEqual(run(['ping'], 0, input).events, [])
  for (const input of ['y\n', 'y\nn\n']) {
    assert.deepEqual(run(['ping'], 0, input).events, ['user', ...discovery, 'closed'])
  }
})

await test('mcp call 等待第二次确认时服务退出，立刻结束等待且不执行', { timeout: 8000 }, async t => {
  const { cwd, env, trace, script } = workspace(t)
  writeFileSync(script, fixture.replace("if (method === 'tools/list') {",
    "if (method === 'tools/list') { setTimeout(() => process.exit(1), 300);"))
  const child = spawn(process.execPath, [entry, 'mcp', 'call', 'docs', 'ping'], {
    cwd, env, timeout: 5000, windowsHide: true,
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
  }
  child.stdin.write('y\n')
  const [code] = await once(child, 'close') as [number | null, NodeJS.Signals | null]
  assert.equal(code, 1, output)
  assert.match(output, /调用参数/)
  assert.match(output, /连接已关闭/)
  assert.doesNotMatch(readFileSync(trace, 'utf8'), /arguments/)
})

await test('mcp call 拦截非对象、未知工具和不符合声明的参数', t => {
  const run = setup(t)
  for (const json of ['{', '[]', 'null']) assert.deepEqual(run(['find', json], 1).events, [])
  for (const args of [['missing'], ['find'], ['find', '{"query":42}'], ['find', '{"query":"ok","extra":1}']]) {
    assert.deepEqual(run(args, 1).events, ['user', ...discovery, 'closed'])
  }
})

await test('mcp call 工具报错、输出校验失败或 RPC 出错均关闭且不重试', t => {
  const run = setup(t)
  for (const query of ['error', 'invalid', 'rpc']) {
    const { events } = run(['find', JSON.stringify({ query })], 1)
    assert.deepEqual(events, ['user', ...discovery, { name: 'find', arguments: { query } }, 'closed'])
  }
})
