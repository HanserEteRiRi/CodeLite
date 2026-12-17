import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))

// 用真实进程记录请求顺序与 stdin 关闭事件。只在临时工作区写入测试标记。
const fixture = `
  const fs = require('node:fs')
  const lines = require('node:readline').createInterface({ input: process.stdin })
  const mark = text => fs.appendFileSync('trace', text + '\\n')
  mark('start')
  if (process.env.KEY !== 'fixture-only' || process.env.SOURCE || process.env.ANTHROPIC_API_KEY) process.exit(1)
  console.error('discard-this-diagnostic')
  lines.on('line', line => {
    const { method, id, params } = JSON.parse(line)
    mark(method)
    if (method === 'notifications/initialized') return
    const tool = { name: params.cursor ? 'lookup' : 'docs.find', description: 'hidden-description', inputSchema: { type: 'object' } }
    const tools = params.cursor ? [tool, { ...tool, name: 'echo-' + process.env.KEY }] : [tool]
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { tools, nextCursor: params.cursor ? undefined : 'page2' }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  lines.on('close', () => mark('closed'))
`

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'codelite-mcp-tools-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const cwd = join(base, 'project')
  const home = join(base, 'home')
  for (const root of [cwd, home]) mkdirSync(join(root, '.code-lite'), { recursive: true })
  const config = join(cwd, '.code-lite', 'mcp.json')
  const script = join(cwd, 'server.cjs')
  const trace = join(cwd, 'trace')
  writeFileSync(script, fixture)
  const local = { name: 'docs', transport: 'stdio', command: 'node', args: ['./server.cjs'], env: { KEY: '${SOURCE}' } }
  const remote = { name: 'docs', transport: 'http', url: 'http://127.0.0.1:1/mcp', headers: {} }
  function save(server: object) {
    writeFileSync(config, JSON.stringify({ version: 1, servers: [server] }))
  }
  save(local)
  writeFileSync(join(home, '.code-lite', 'mcp.json'), JSON.stringify({ version: 1, servers: [remote] }))
  const env = {
    HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    ANTHROPIC_API_KEY: 'model-test-only', SOURCE: 'fixture-only',
  }
  const args = [entry, 'mcp', 'tools', 'docs', '--project']
  function run(input: string, expected: number, argv = args) {
    const result = spawnSync(process.execPath, argv, { cwd, env, timeout: 6000, input, encoding: 'utf8' })
    assert.ifError(result.error)
    const output = result.stdout + result.stderr
    assert.equal(result.status, expected, output)
    assert.doesNotMatch(output, /fixture-only|model-test-only|discard-this-diagnostic|hidden-description|example.invalid/)
    return output
  }
  return { cwd, env, args, run, trace, save, local, script }
}

await test('mcp tools 项目服务明确授权后才启动，分页列出名称，按顺序握手并关闭', t => {
  const { run, trace, args } = setup(t)
  for (const input of ['', 'n\n']) {
    const output = run(input, 0)
    assert.match(output, /项目 MCP 服务.*docs/)
    assert.match(output, /server\.cjs/)
    assert.match(output, /SOURCE/)
    assert.match(output, /已取消/)
  }
  assert.match(run('n\n', 0, args.slice(0, -1)), /用户 MCP 服务.*HTTP/)
  assert.equal(existsSync(trace), false)
  const output = run('yes\n', 0)
  assert.match(output, /3 个工具/)
  assert.match(output, /已隐藏/)
  assert.match(output, /docs\.find/)
  assert.match(output, /lookup/)
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'),
    ['start', 'initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'closed'])
})

await test('mcp tools 变量缺失和程序不存在时不启动，不回显协议错误原文', t => {
  const { run, save, local, trace, script } = setup(t)
  save({ ...local, env: { KEY: '${MISSING}' } })
  assert.match(run('y\n', 1), /环境变量/)
  save({ ...local, command: 'no-such-test-program' })
  assert.match(run('y\n', 1), /找不到/)
  assert.equal(existsSync(trace), false)
  save({ ...local, command: process.execPath })
  writeFileSync(script, "console.log('fixture-only')")
  assert.match(run('y\n', 1), /格式无效/)
})

await test('mcp tools 确认期间配置变化时不启动任何版本', { timeout: 8000 }, async t => {
  const { cwd, env, args, save, local, trace } = setup(t)
  const child = spawn(process.execPath, args, { cwd, env, timeout: 5000, windowsHide: true })
  let output = ''
  let replied = false
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    output += text
    if (!replied && output.includes('[y/N]')) {
      replied = true
      save({ ...local, args: ['./other.cjs'] })
      child.stdin.end('y\n')
    }
  })
  child.stderr.setEncoding('utf8').on('data', (text: string) => { output += text })
  const [code] = await once(child, 'close') as [number | null, NodeJS.Signals | null]
  assert.equal(code, 1, output)
  assert.match(output, /已变化/)
  assert.equal(existsSync(trace), false)
})

await test('HTTP 命令核对变量、列出工具，只有第二次确认才调用，结果隐藏认证信息', { timeout: 15000 }, async t => {
  const { cwd, env, save } = setup(t)
  const events: string[] = []
  const server = createServer((request, response) => {
    assert.equal(request.url, '/mcp')
    assert.equal(request.headers['x-api-key'], env.SOURCE)
    assert.equal(request.headers.authorization, undefined)
    let body = ''
    request.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      const { method, id, params } = JSON.parse(body) as { method: string, id?: number, params: unknown }
      events.push(method)
      if (method === 'notifications/initialized') return response.writeHead(202).end()
      if (method === 'tools/call') assert.deepEqual(params, { name: 'find', arguments: { query: '笔记' } })
      const result = method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'docs', version: '1' } }
        : method === 'tools/list'
          ? { tools: [{ name: 'find', inputSchema: { type: 'object' } }] }
          : { content: [{ type: 'text', text: '找到笔记 ' + env.SOURCE }] }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/mcp`
  const remote = { name: 'docs', transport: 'http', url, headers: { 'X-Api-Key': '${SOURCE}' } }

  async function run(input: string, args: string[], expected = 0, change = false) {
    const child = spawn(process.execPath, [entry, 'mcp', ...args, '--project'], { cwd, env, timeout: 5000, windowsHide: true })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      output += text
      if (!child.stdin.writableEnded && output.includes('[y/N]')) {
        if (change) save({ ...remote, url: url + '/changed' })
        child.stdin.end(input)
      }
    })
    child.stderr.setEncoding('utf8').on('data', (text: string) => { output += text })
    const [code] = await once(child, 'close') as [number | null, NodeJS.Signals | null]
    assert.equal(code, expected, output)
    assert.ok(output.includes(url))
    assert.doesNotMatch(output, /fixture-only|model-test-only/)
    return output
  }
  const tools = ['tools', 'docs']
  const call = ['call', 'docs', 'find', '{"query":"笔记"}']
  const discovery = ['initialize', 'notifications/initialized', 'tools/list']
  save({ ...remote, headers: { 'X-Api-Key': '${MISSING}' } })
  assert.match(await run('n\n', tools), /已取消/)
  assert.match(await run('y\n', tools, 1), /环境变量/)
  save(remote)
  assert.match(await run('y\n', tools, 1, true), /已变化/)
  assert.deepEqual(events, [])
  save(remote)
  assert.match(await run('y\n', tools), /1 个工具\s+find/)
  assert.deepEqual(events.splice(0), discovery)
  assert.match(await run('y\nn\n', call), /未调用工具/)
  assert.deepEqual(events.splice(0), discovery)
  assert.match(await run('y\ny\n', call), /找到笔记 …/)
  assert.deepEqual(events, [...discovery, 'tools/call'])
})
