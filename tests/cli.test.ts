import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { parseArgs } from '../src/cli.ts'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))

await test('参数解析可以直接传入数组，无需启动终端进程', () => {
  assert.equal(parseArgs([]), 'help')
  assert.equal(parseArgs(['']), 'unknown')
  assert.equal(parseArgs(['-h']), 'help')
  assert.equal(parseArgs(['--version']), 'version')
  assert.equal(parseArgs(['--oops']), 'unknown')
  assert.equal(parseArgs(['--help', 'extra']), 'too-many')
  assert.equal(parseArgs(['ask', '解释项目结构']), 'ask')
  assert.equal(parseArgs(['ask']), 'missing-prompt')
  assert.equal(parseArgs(['ask', '  ']), 'missing-prompt')
  assert.equal(parseArgs(['ask', 'a', 'b']), 'too-many')
  assert.equal(parseArgs(['chat']), 'chat')
  assert.equal(parseArgs(['chat', 'extra']), 'too-many')
  assert.equal(parseArgs(['chat', '--save']), 'chat')
  assert.equal(parseArgs(['chat', '--save', 'extra']), 'too-many')
  assert.equal(parseArgs(['chat', '--resume']), 'missing-session')
  assert.equal(parseArgs(['chat', '--resume', 'id']), 'chat')
  assert.equal(parseArgs(['chat', '--resume', 'id', 'extra']), 'too-many')
  assert.equal(parseArgs(['chat', '--resume-title', '测试']), 'chat')
  assert.equal(parseArgs(['chat', '--resume-title']), 'missing-session')
  assert.equal(parseArgs(['sessions']), 'sessions')
  assert.equal(parseArgs(['sessions', 'list']), 'sessions')
  assert.equal(parseArgs(['sessions', 'show', 'id']), 'sessions')
  assert.equal(parseArgs(['sessions', 'show']), 'invalid-sessions')
  assert.equal(parseArgs(['sessions', 'show', 'id', 'extra']), 'invalid-sessions')
  assert.equal(parseArgs(['sessions', 'rename', 'id', '标题']), 'sessions')
  assert.equal(parseArgs(['sessions', 'delete', 'id']), 'sessions')
  for (const args of [['remove'], ['list', 'extra'], ['rename', 'id'], ['delete'], ['delete', 'id', 'yes']]) {
    assert.equal(parseArgs(['sessions', ...args]), 'invalid-sessions')
  }
})

function runCli(...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.ifError(result.error)
  return result
}

await test('直接启动和请求帮助时显示相同用法', () => {
  const help = runCli('--help')
  assert.equal(help.status, 0)
  assert.match(help.stdout, /CodeLite/)
  assert.match(help.stdout, /-h, --help, help/)
  assert.match(help.stdout, /-v, --version, version/)
  assert.match(help.stdout, /\bchat\b/)
  assert.equal(help.stderr, '')

  for (const args of [[], ['-h'], ['help']]) {
    const result = runCli(...args)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, help.stdout)
  }
})

await test('所有版本命令都输出 package.json 中的版本号', () => {
  for (const alias of ['--version', '-v', 'version']) {
    const result = runCli(alias)
    assert.equal(result.status, 0)
    assert.equal(result.stdout.trim(), pkg.version)
    assert.equal(result.stderr, '')
  }
})

await test('版本命令不接受额外参数', () => {
  const result = runCli('--version', 'extra')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /参数过多/)
})

await test('输入未知参数时提示如何查看帮助，并返回失败状态', () => {
  const result = runCli('--oops')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /无法识别参数/)
  assert.match(result.stderr, /--help/)
})

await test('帮助命令后多写参数时，单独提示参数过多', () => {
  const result = runCli('--help', 'extra')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /参数过多/)
  assert.match(result.stderr, /--help/)
})
