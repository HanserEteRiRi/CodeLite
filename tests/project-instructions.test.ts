import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { readProjectInstructions } from '../src/project-instructions.ts'

const marker = '合成私有指令'

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-instructions-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, '私有项目目录')
  await mkdir(workspace)
  const file = join(workspace, 'AGENTS.md')
  const outside = join(base, 'AGENTS.md')
  const read = () => readProjectInstructions(workspace)
  async function expectRejection() {
    await assert.rejects(read(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.trim())
      assert.ok(!error.message.includes(marker))
      assert.ok(!error.message.includes(base))
      assert.doesNotMatch(error.message, /私有项目目录|codelite-instructions-/)
      return true
    })
  }
  return { workspace, file, outside, read, expectRejection }
}

await test('只读取指定工作区根目录的 AGENTS.md，不搜索父目录、子目录或其他文件', async t => {
  const { workspace, file, outside, read } = await fixture(t)
  const child = join(workspace, '子目录')
  await mkdir(child)
  await writeFile(outside, '父目录指令')
  await writeFile(join(child, 'AGENTS.md'), '子目录指令')
  await writeFile(join(workspace, 'README.md'), '项目介绍')
  assert.equal(await read(), undefined)
  await writeFile(file, '本项目指令')
  assert.equal(await read(), '本项目指令')
})

await test('空文件和纯空白文件不提供指令，非空文件只去掉开头的 UTF-8 BOM', async t => {
  const { file, read } = await fixture(t)
  for (const value of ['', '  \t\r\n', '\ufeff \n　']) {
    await writeFile(file, value)
    assert.equal(await read(), undefined)
  }
  const body = '  项目要求🌱\r\n\t缩进  \n\n'
  await writeFile(file, '\ufeff' + body)
  assert.equal(await read(), body)
})

await test('按 UTF-8 原始字节计入 BOM，允许 32768 字节，超出一字节即拒绝', async t => {
  const { file, read, expectRejection } = await fixture(t)
  const prefix = '\ufeff' + marker + '界'.repeat(10000)
  const content = prefix + 'x'.repeat(32768 - Buffer.byteLength(prefix))
  await writeFile(file, content)
  assert.equal(await read(), content.slice(1))
  await writeFile(file, content + 'x')
  await expectRejection()
})

await test('拒绝非法 UTF-8 和 NUL，错误不披露正文或路径', async t => {
  const { file, expectRejection } = await fixture(t)
  for (const bytes of [[0xc3, 0x28], [0xe4, 0xb8], [0, 65]]) {
    await writeFile(file, Buffer.concat([Buffer.from(marker), Buffer.from(bytes)]))
    await expectRejection()
  }
})

await test('拒绝同名目录', async t => {
  const { file, expectRejection } = await fixture(t)
  await mkdir(file)
  await expectRejection()
})

await test('拒绝同名目录链接，包括 Windows 目录联接', async t => {
  const { file, outside, expectRejection } = await fixture(t)
  await mkdir(outside)
  await symlink(outside, file, process.platform === 'win32' ? 'junction' : 'dir')
  await expectRejection()
})

await test('拒绝指向外部文件的硬链接', async t => {
  const { file, outside, expectRejection } = await fixture(t)
  await writeFile(outside, marker)
  await link(outside, file)
  await expectRejection()
})

await test('拒绝指向外部文件的符号链接', async t => {
  const { file, outside, expectRejection } = await fixture(t)
  await writeFile(outside, marker)
  try {
    await symlink(outside, file, 'file')
  } catch (error) {
    if (process.platform === 'win32' && error instanceof Error && 'code' in error &&
        (error.code === 'EPERM' || error.code === 'EACCES')) {
      t.skip('当前 Windows 账户无权创建文件符号链接')
      return
    }
    throw error
  }
  await expectRejection()
})
