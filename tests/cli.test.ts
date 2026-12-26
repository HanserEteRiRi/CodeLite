import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { parseArgs, parseInvocation } from '../src/cli.ts'
import { reviewProjectInstructions } from '../src/terminal.ts'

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
  assert.equal(parseArgs(['config', 'test', '--tools']), 'config')
  assert.equal(parseArgs(['config', 'test', '--tools', 'extra']), 'invalid-config')
  assert.equal(parseArgs(['config', 'save', '--tools']), 'invalid-config')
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

await test('只在 ask 或 chat 后识别项目指令开关，保留问题和会话参数', () => {
  assert.deepEqual(parseInvocation(['ask', '--instructions', '说明项目']), {
    command: 'ask', args: ['说明项目'], instructions: true, skills: false,
  })
  assert.deepEqual(parseInvocation(['chat', '--instructions', '--resume-title', '测试']), {
    command: 'chat', args: ['--resume-title', '测试'], instructions: true, skills: false,
  })
  assert.equal(parseInvocation(['chat', '--instructions', '--save']).command, 'chat')
  assert.equal(parseInvocation(['ask', '--instructions']).command, 'missing-prompt')
  assert.equal(parseInvocation(['chat', '--instructions', '--resume']).command, 'missing-session')
  assert.equal(parseInvocation(['chat', '--resume-title', '--instructions']).instructions, false)
  assert.equal(parseInvocation(['sessions', '--instructions']).command, 'invalid-sessions')
})

await test('技能开关与项目指令可组合，不能从标题或离线命令误启用', () => {
  assert.deepEqual(parseInvocation(['chat', '--skills', '--instructions', '--save']), {
    command: 'chat', args: ['--save'], instructions: true, skills: true,
  })
  assert.deepEqual(parseInvocation(['ask', '--instructions', '--skills', '检查']), {
    command: 'ask', args: ['检查'], instructions: true, skills: true,
  })
  assert.equal(parseInvocation(['chat', '--resume-title', '--skills']).skills, false)
  assert.equal(parseInvocation(['ask', '--skills']).command, 'missing-prompt')
  assert.equal(parseInvocation(['skills', 'list']).command, 'skills')
  assert.equal(parseInvocation(['skills', 'show', 'audit']).command, 'skills')
  assert.equal(parseInvocation(['skills', 'show']).command, 'invalid-skills')
  assert.equal(parseInvocation(['skills', 'list', 'extra']).command, 'invalid-skills')
})

await test('在线 MCP 选择明确区分来源、支持组合，不从任务或恢复标题解析', () => {
  assert.deepEqual(parseInvocation(['chat', '--mcp', 'docs', '--skills', '--project-mcp', 'repo', '--save']), {
    command: 'chat', args: ['--save'], instructions: false, skills: true,
    mcp: [{ name: 'docs', project: false }, { name: 'repo', project: true }],
  })
  assert.equal(parseInvocation(['ask', '--project-mcp', 'docs']).command, 'missing-prompt')
  assert.equal(parseInvocation(['chat', '--resume-title', '--mcp']).mcp, undefined)
  assert.equal(parseInvocation(['ask', '说明 --mcp docs']).mcp, undefined)
  for (const args of [['--mcp'], ['--project-mcp', '../bad'], ['--mcp', '--save'],
    ['--mcp', 'docs', '--project-mcp', 'docs'], ['--mcp', 'docs', '--mcp', 'docs']]) {
    assert.equal(parseInvocation(['chat', ...args]).command, 'invalid-mcp')
  }
})

await test('技能管理命令只接受对应的参数且禁止重复选项', () => {
  for (const args of [
    ['add', './review'], ['add', './SKILL.md', '--name', 'review', '--project'],
    ['add', './review', '--project', '--name', 'review'], ['remove', 'review', '--project'],
    ['show', 'review', 'references/guide.md'],
  ]) assert.equal(parseInvocation(['skills', ...args]).command, 'skills')
  for (const args of [
    ['add'], ['add', '--project'], ['add', '.', '--name'], ['add', '.', '--name', '--project'],
    ['add', '.', '--name', 'a', '--name', 'b'], ['add', '.', '--project', '--project'],
    ['remove'], ['remove', 'review', '--name', 'other'], ['remove', 'review', '--all'],
    ['show', 'review', 'scripts/run.js'], ['show', 'review', 'references/a', 'extra'],
  ]) assert.equal(parseInvocation(['skills', ...args]).command, 'invalid-skills')
})

await test('交互确认默认跳过项目指令，预览转义控制字符并再次询问', async () => {
  const content = '检查代码\r\n\u001b[31m私有规则\u202e'
  const shown: string[] = []
  const review = (...answers: string[]) => reviewProjectInstructions(
    content, () => Promise.resolve(answers.shift()), text => shown.push(text),
  )
  for (const answer of ['', 'n', 'yes please', '下一条任务']) assert.equal(await review(answer), false)
  assert.equal(await review(), false)
  assert.equal(await review('Y'), true)
  assert.equal(shown.length, 0)
  assert.equal(await review('v'), false)
  assert.equal(await review('v', 'yes'), true)
  assert.equal(shown.length, 2)
  assert.equal(shown[0], '│ 检查代码\n│ \\u001b[31m私有规则\\u202e')
})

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
