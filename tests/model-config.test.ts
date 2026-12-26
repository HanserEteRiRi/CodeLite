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
const credentials = { ANTHROPIC_API_KEY: 'private-key-test', ANTHROPIC_AUTH_TOKEN: 'private-token-test' }
const secrets = /private-key-test|private-token-test|private-invalid-test/
const snapshot = {
  ANTHROPIC_MODEL: 'saved-model',
  ANTHROPIC_BASE_URL: 'https://gateway.invalid/private-route',
  CODELITE_CONTEXT_WINDOW: '65000',
  CODELITE_AUTO_COMPACT: '1',
  ...credentials,
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'codelite-model-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'project')
  const other = join(root, 'other')
  for (const dir of [home, project, other]) mkdirSync(dir)
  const file = join(home, '.code-lite', 'model.json')

  function run(command: string, env: NodeJS.ProcessEnv = {}, input = '', status = 0, cwd = project) {
    const result = spawnSync(process.execPath, [entry, ...command.split(' ')], {
      cwd, input, encoding: 'utf8', timeout: 10000,
      env: {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
        HOME: home, USERPROFILE: home, TEMP: root, TMP: root, TMPDIR: root, ...env,
      },
    })
    assert.ifError(result.error)
    const output = result.stdout + result.stderr
    assert.doesNotMatch(output, secrets)
    assert.equal(result.status, status, output)
    return output
  }

  return { run, file, project, other, home }
}

await test('配置向导拒绝从管道读取，即使给出完整输入也不创建文件', t => {
  const { run, file } = fixture(t)
  assert.match(run('config setup', snapshot, 'model\n\n\n\n1\nprivate-key-test\ny\n', 1), /交互终端/)
  assert.equal(existsSync(file), false)
})

await test('运行上限只作用于当前进程，非法值不回显或写入文件', t => {
  const { run, file } = fixture(t)
  const limits = { CODELITE_MAX_STEPS: '50', CODELITE_MAX_RETRIES: '3' }
  assert.match(run('config show', limits), /每轮最多 50 步.*最多重试 3 次/)
  assert.match(run('config show', { CODELITE_MAX_RETRIES: 'private-invalid-test' }, '', 1), /CODELITE_MAX_RETRIES/)
  assert.match(run('config show', { CODELITE_MAX_STEPS: '0' }, '', 1), /CODELITE_MAX_STEPS/)
  run('config save', { ...snapshot, ...limits }, 'y\n')
  assert.doesNotMatch(readFileSync(file, 'utf8'), /maxSteps|maxRetries/)
  assert.match(run('config show'), /每轮最多 12 步.*最多重试 0 次/)
})

await test('config 只读显示，忽略工作区同名文件', t => {
  const { run, project, file } = fixture(t)
  mkdirSync(join(project, '.code-lite'))
  writeFileSync(join(project, '.code-lite', 'model.json'), '{"model":"project-model"}')
  const output = run('config')
  assert.equal(output, run('config show'))
  assert.doesNotMatch(output, /project-model/)
  assert.match(output, /^模型协议 {2}Anthropic Messages · 默认$/m)
  assert.match(run('config show', { CODELITE_PROVIDER: 'anthropic' }), /模型协议 {2}Anthropic Messages · 环境变量/)
  assert.match(output, /未设置/)
  assert.equal(existsSync(file), false)
})

await test('保存后跨目录生效，显示来源和服务 origin，默认不保存凭证', t => {
  const { run, file, other } = fixture(t)
  run('config save', snapshot, 'y\n')
  const saved = readFileSync(file, 'utf8')
  assert.doesNotMatch(saved, secrets)
  const shown = run('config show', {}, '', 0, other)
  assert.doesNotMatch(shown, /private-route/)
  for (const value of ['saved-model', 'https://gateway.invalid', '65000', '自动摘要']) {
    assert.ok(shown.split('\n').some(line => line.includes(value) && line.includes('用户配置')), shown)
  }
  assert.match(shown, /未设置/)
  const auth = { ANTHROPIC_API_KEY: credentials.ANTHROPIC_API_KEY }
  assert.match(run('chat', auth, '/exit\n', 1, other), /ANTHROPIC_BASE_URL/)
  const explicit = { ...auth, ANTHROPIC_BASE_URL: snapshot.ANTHROPIC_BASE_URL }
  const chat = run('chat', explicit, '/exit\n', 0, other)
  assert.match(chat, /自动摘要已开启/)
  assert.match(chat, /Anthropic Messages/)
  const override = run('config', {
    ...auth, ANTHROPIC_MODEL: 'temporary-model', ANTHROPIC_BASE_URL: 'https://other.invalid',
    CODELITE_CONTEXT_WINDOW: '72000', CODELITE_AUTO_COMPACT: '0',
  })
  for (const value of ['temporary-model', 'https://other.invalid', '72000', '自动摘要', '凭证']) {
    assert.ok(override.split('\n').some(line => line.includes(value) && line.includes('环境变量')), override)
  }
  assert.equal(readFileSync(file, 'utf8'), saved)
})

await test('保存和清除默认取消，确认后才删除配置', t => {
  const { run, file } = fixture(t)
  run('config save', snapshot, '\n')
  assert.equal(existsSync(file), false)
  run('config save', snapshot, 'y\n')
  const saved = readFileSync(file, 'utf8')
  run('config clear', {}, '\n')
  assert.equal(readFileSync(file, 'utf8'), saved)
  run('config clear', {}, 'y\n')
  assert.equal(existsSync(file), false)
  assert.doesNotMatch(run('config'), /saved-model/)
})

await test('无效环境不能覆盖旧配置，损坏的配置拒绝读取且不输出原文', t => {
  const { run, file } = fixture(t)
  run('config save', snapshot, 'y\n')
  const saved = readFileSync(file, 'utf8')
  for (const env of [
    credentials,
    { ...snapshot, ANTHROPIC_BASE_URL: 'https://gateway.invalid/?key=private-invalid-test' },
    { ...snapshot, CODELITE_CONTEXT_WINDOW: '1' },
  ]) {
    run('config save', env, 'y\n', 1)
    assert.equal(readFileSync(file, 'utf8'), saved)
  }
  writeFileSync(file, '{"model":"private-invalid-test"')
  run('config show', {}, '', 1)
  run('chat', snapshot, '/exit\n', 1)
})

await test('加密保存后仅向原服务发送所选凭证，切换地址或篡改路径时拒绝发送',
  { skip: process.platform !== 'win32' }, async t => {
    const { run, home, file, other } = fixture(t)
    const requests: { path: string | undefined, token: boolean, key: boolean }[] = []
    const server = createServer((req, res) => {
      requests.push({
        path: req.url,
        token: req.headers.authorization === 'Bearer ' + credentials.ANTHROPIC_AUTH_TOKEN,
        key: req.headers['x-api-key'] !== undefined,
      })
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'fixture' } }))
    })
    t.after(() => { server.close(); server.closeAllConnections() })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const origin = `http://127.0.0.1:${address.port}`
    const env = { ...snapshot, ANTHROPIC_BASE_URL: origin + '/provider/v1/' }
    run('config save --with-credential', env, 'y\n')
    const saved = readFileSync(file, 'utf8')
    assert.doesNotMatch(saved, secrets)
    assert.match(run('config show'), /凭证.*用户配置/)
    const child = spawn(process.execPath, [entry, 'ask', '测试'], {
      cwd: other, timeout: 20000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home },
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (part: string) => { output += part })
    }
    child.stdin.end()
    const [code] = await once(child, 'close') as [number | null]
    assert.doesNotMatch(output, secrets)
    assert.equal(code, 1, output)
    assert.deepEqual(requests, [{ path: '/provider/v1/messages', token: true, key: false }])
    assert.match(run('chat', { ANTHROPIC_BASE_URL: origin + '/changed' }, '/exit\n', 1), /地址/)
    writeFileSync(file, saved.replace('/provider', '/changed'))
    assert.match(run('chat', {}, '/exit\n', 1), /解密/)
    run('config save', env, 'y\n')
    assert.match(run('config'), /凭证.*未设置/)
  })

await test('拒绝凭证参数和多余选项，文件保持原样', t => {
  const { run, file } = fixture(t)
  for (const args of ['save private-key-test', 'show --with-credential', 'clear yes', 'save --with-credential extra']) {
    run('config ' + args, snapshot, 'y\n', 1)
  }
  assert.equal(existsSync(file), false)
})

const openAI = { CODELITE_PROVIDER: 'openai' }
const gateway = { ...openAI, OPENAI_MODEL: 'responses-model', OPENAI_BASE_URL: 'http://127.0.0.1:9999/private-route/v1/' }

await test('OpenAI 独立读取环境变量、保存和清除，环境凭证不能被磁盘地址重定向', t => {
  const { run, home, file } = fixture(t)
  const other = join(home, '.code-lite', 'openai.json')
  run('config save', snapshot, 'y\n')
  const original = readFileSync(file, 'utf8')
  const defaults = run('config show', { ...snapshot, ...openAI })
  assert.match(defaults, /OpenAI Responses/)
  assert.match(defaults, /https:\/\/api\.openai\.com/)
  assert.doesNotMatch(defaults, /saved-model|gateway|ANTHROPIC/)
  assert.match(run('config save', { ...snapshot, ...openAI }, 'y\n', 1), /OPENAI_MODEL/)
  assert.match(run('config save', { ...gateway, OPENAI_BASE_URL: 'http://remote.invalid' }, 'y\n', 1), /OPENAI_BASE_URL/)
  assert.match(run('config save', { ...gateway, OPENAI_API_KEY: 'private-key-test' }, 'y\n'), /openai\.json/)
  const saved = readFileSync(other, 'utf8')
  assert.doesNotMatch(saved, secrets)
  assert.match(saved, /"baseURL": "http:\/\/127\.0\.0\.1:9999\/private-route"/)
  const shown = run('config', { ...openAI, ...credentials, ANTHROPIC_CUSTOM_HEADERS: 'x-test: fake' })
  assert.match(shown, /responses-model.*用户配置/)
  assert.doesNotMatch(shown, /private-route|启动将被阻止|ANTHROPIC/)
  assert.match(run('chat', { ...openAI, ...credentials }, '/exit\n', 1), /OPENAI_API_KEY/)
  assert.match(run('chat', { ...openAI, OPENAI_API_KEY: 'private-key-test' }, '/exit\n', 1), /OPENAI_BASE_URL/)
  assert.match(run('config clear', openAI, 'y\n'), /openai\.json/)
  assert.equal(existsSync(other), false)
  assert.equal(readFileSync(file, 'utf8'), original)
})

await test('同一服务的 Windows 密文不能跨协议、跨路径使用', { skip: process.platform !== 'win32' }, t => {
  const { run, home, file } = fixture(t)
  const other = join(home, '.code-lite', 'openai.json')
  run('config save --with-credential', { ...gateway, OPENAI_API_KEY: 'private-key-test' }, 'y\n')
  const saved = readFileSync(other, 'utf8')
  assert.doesNotMatch(saved, secrets)
  assert.match(run('config', openAI), /Windows 加密/)
  assert.match(run('config test', openAI, 'n\n'), /已取消，未发送请求/)
  writeFileSync(file, saved)
  assert.match(run('chat', {}, '/exit\n', 1), /解密/)
  writeFileSync(other, saved.replace('/private-route', '/changed'))
  assert.match(run('chat', openAI, '/exit\n', 1), /解密/)
  run('config save --with-credential', {
    ANTHROPIC_BASE_URL: gateway.OPENAI_BASE_URL, ANTHROPIC_MODEL: 'model', ANTHROPIC_API_KEY: 'private-token-test',
  }, 'y\n')
  writeFileSync(other, readFileSync(file))
  assert.match(run('chat', openAI, '/exit\n', 1), /解密/)
})
