import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const url = 'https://example.invalid/private-route'
const header = 'Authorization=Bearer ${PRIVATE_TOKEN}'
const remote = { name: 'remote', transport: 'http', url, headers: { Authorization: 'Bearer ${PRIVATE_TOKEN}' } }
const addRemote = ['add', 'remote', '--header', header, '--url', url]

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'code-lite-mcp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(home)
  mkdirSync(cwd)
  const user = join(home, '.code-lite', 'mcp.json')
  const project = join(cwd, '.code-lite', 'mcp.json')

  function run(args: string[], input = '', status = 0) {
    const result = spawnSync(process.execPath, [entry, 'mcp', ...args], {
      cwd, input, encoding: 'utf8', timeout: 5000,
      env: { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PRIVATE_TOKEN: 'fixture-only' },
    })
    assert.ifError(result.error)
    const output = result.stdout + result.stderr
    assert.equal(result.status, status, output)
    assert.doesNotMatch(output, /private-route|Authorization|Bearer|PRIVATE_TOKEN|fixture-only|LOCAL_KEY|LOCAL_SECRET|writeFileSync|hidden-command/i)
    return output
  }

  return { run, user, project, cwd }
}

function checkConfig(path: string, servers: unknown[]) {
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 1, servers })
}

await test('mcp 无需密钥即可管理用户配置，项目同名服务独立增删', t => {
  const { run, user, project } = setup(t)
  run(addRemote, 'yes\n')
  run(['add', 'remote', '--project', '--', 'hidden-command'], 'y\n')
  assert.match(readFileSync(project, 'utf8'), /hidden-command/)
  checkConfig(user, [remote])
  const list = run([])
  assert.match(list, /remote/)
  assert.match(list, /http/i)
  assert.doesNotMatch(list, /stdio/i)
  const scoped = run(['list', '--project'])
  assert.match(scoped, /remote/)
  assert.match(scoped, /stdio/i)
  assert.doesNotMatch(scoped, /http/i)
  run(['remove', 'remote', '--project'], 'yes\n')
  assert.doesNotMatch(run(['--project']), /remote/)
  checkConfig(user, [remote])
})

await test('mcp 保存原始变量引用和参数，预览、列出及删除均不启动程序', t => {
  const { run, user, cwd } = setup(t)
  const args = ['-e', "require('node:fs').writeFileSync('started', '1')"]
  run(['add', 'local', '--protocol', 'stdio', '--env', 'LOCAL_KEY=${LOCAL_SECRET}', '--', process.execPath, ...args], 'y\n')
  checkConfig(user, [{
    name: 'local', transport: 'stdio', command: process.execPath, args, env: { LOCAL_KEY: '${LOCAL_SECRET}' },
  }])
  run(addRemote, 'yes\n')
  const list = run(['list'])
  assert.match(list, /local/)
  assert.match(list, /remote/)
  run(['remove', 'local'], 'y\n')
  checkConfig(user, [remote])
  assert.equal(existsSync(join(cwd, 'started')), false)
})

await test('mcp 写锁冲突与损坏配置只给出安全提示，保留原文件', t => {
  const { run, user } = setup(t)
  run(addRemote, 'y\n')
  writeFileSync(user + '.tmp', 'fixture-only')
  assert.match(run(['remove', 'remote'], 'y\n', 1), /mcp\.json\.tmp/)
  checkConfig(user, [remote])
  const broken = '{"PRIVATE_TOKEN":"fixture-only"'
  writeFileSync(user, broken)
  assert.match(run(['list'], '', 1), /mcp\.json/)
  assert.equal(readFileSync(user, 'utf8'), broken)
})

await test('mcp 添加和删除遇到回车或输入结束都取消', t => {
  const { run, user } = setup(t)
  for (const input of ['', '\n']) {
    run(addRemote, input)
    assert.equal(existsSync(user), false)
  }
  run(addRemote, 'y\n')
  for (const input of ['', '\n']) {
    run(['remove', 'remote'], input)
    checkConfig(user, [remote])
  }
})

await test('mcp 拒绝同层重名、删除不存在的服务和错误参数，保留已有配置', t => {
  const { run, user } = setup(t)
  run(addRemote, 'y\n')
  run(['add', 'remote', '--', 'hidden-command'], 'y\n', 1)
  run(['remove', 'missing'], 'y\n', 1)
  run(['add', 'broken', '--header', header, '--url'], 'y\n', 1)
  checkConfig(user, [remote])
})
