import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))

async function run(t: TestContext, input: string, command = 'demo') {
  const cwd = await mkdtemp(join(tmpdir(), 'codelite-cli-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const original = join(cwd, 'hello.mjs')
  await writeFile(original, '原目录中的同名文件')
  const result = spawnSync(process.execPath, [entry, command], {
    cwd, input, encoding: 'utf8', timeout: 15000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(await readFile(original, 'utf8'), '原目录中的同名文件')
  return result.stdout
}

async function demo(t: TestContext, input: string, command = 'demo') {
  const output = await run(t, input, command)
  const temp = /^临时工作区 (.+)$/m.exec(output)?.[1]
  assert.ok(temp && isAbsolute(temp))
  assert.equal(existsSync(temp), false)
  assert.match(output, /离线演示.*模型请求.*list_files.*read_file.*edit_file/s)
  const before = output.indexOf("-console.log('Hello')")
  const after = output.indexOf("+console.log('你好，CodeLite！')")
  assert.ok(before > output.indexOf('edit_file') && after > before, output)
  return output.slice(after + "+console.log('你好，CodeLite！')".length)
}

await test('帮助菜单列出演示命令和别名', async t => {
  const help = await run(t, '', '--help')
  assert.match(help, /--demo/)
  assert.match(help, /(?:^|[ ,])demo\b/m)
})

await test('两次批准后运行临时脚本并显示真实输出', async t => {
  const output = await demo(t, 'y\ny\n')
  assert.match(output, /run_command.*你好，CodeLite！.*验证通过/s)
})

await test('拒绝编辑、输入结束或回答无效时重新读取原文，跳过命令', async t => {
  for (const input of ['n\n', '', 'invalid\ny\ny\n']) {
    const output = await demo(t, input)
    assert.match(output, /read_file.*保留原文/s)
    assert.doesNotMatch(output, /run_command|验证通过/)
  }
})

await test('--demo 接受编辑后仍可拒绝运行命令', async t => {
  const output = await demo(t, 'y\nn\n', '--demo')
  assert.match(output, /run_command.*已跳过运行/s)
  assert.doesNotMatch(output, /验证通过/)
})
