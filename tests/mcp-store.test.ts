import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { readMcpConfig } from '../src/mcp-store.ts'

const docs = { name: 'docs', transport: 'http', url: 'https://example.com/mcp', headers: {} } as const
const empty = JSON.stringify({ version: 1, servers: [] })

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-mcp-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const home = join(base, '用户')
  const project = join(base, '项目')
  await mkdir(home)
  await mkdir(project)
  const directory = join(project, '.code-lite')
  return { home, project, directory, path: join(directory, 'mcp.json') }
}

await test('MCP 配置按目录隔离，缺省读取和非法保存不创建目录', async t => {
  const { home, project, directory, path } = await fixture(t)
  const config = await readMcpConfig(project)
  assert.deepEqual(config.servers, [])
  await assert.rejects(config.save([{ ...docs, name: '' }]))
  await assert.rejects(config.save([{ ...docs, url: docs.url + 'a'.repeat(256 * 1024) }]))
  assert.deepEqual(await readdir(project), [])
  await config.save([docs])
  assert.deepEqual(await readdir(directory), ['mcp.json'])
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  const updated = await readMcpConfig(project)
  assert.deepEqual(updated.servers, [docs])
  assert.deepEqual((await readMcpConfig(home)).servers, [])
  assert.deepEqual(await readdir(home), [])
  await updated.save([])
  assert.deepEqual((await readMcpConfig(project)).servers, [])
})

await test('MCP 拒绝损坏的 JSON、未知结构、无效 UTF-8 和超限文件', async t => {
  const { project, directory, path } = await fixture(t)
  await mkdir(directory)
  const limit = 256 * 1024
  await writeFile(path, empty.padEnd(limit))
  assert.deepEqual((await readMcpConfig(project)).servers, [])
  const invalid = Buffer.from(JSON.stringify({ version: 1, servers: [docs] }))
  invalid[invalid.indexOf('example')] = 0xff
  for (const data of ['{', '', '[]', '{"version":2,"servers":[]}', invalid, empty.padEnd(limit + 1)]) {
    await writeFile(path, data)
    await assert.rejects(readMcpConfig(project))
  }
})

await test('确认期间新增、删除或只改空白也拒绝覆盖，撤销临时文件', async t => {
  const { project, directory, path } = await fixture(t)
  const initial = await readMcpConfig(project)
  await mkdir(directory)
  await writeFile(path, empty)
  await assert.rejects(initial.save([docs]))
  const config = await readMcpConfig(project)
  await writeFile(path, empty + ' ')
  await assert.rejects(config.save([docs]))
  assert.equal(await readFile(path, 'utf8'), empty + ' ')
  await unlink(path)
  await assert.rejects(config.save([docs]))
  assert.deepEqual(await readdir(directory), [])
})

await test('独占临时文件保护并发保存，保留已有临时文件', async t => {
  const { project, directory, path } = await fixture(t)
  await mkdir(directory)
  const first = await readMcpConfig(project)
  const second = await readMcpConfig(project)
  const results = await Promise.allSettled([first.save([docs]), second.save([])])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const config = await readMcpConfig(project)
  assert.deepEqual(config.servers, results[0]?.status === 'fulfilled' ? [docs] : [])
  await writeFile(path + '.tmp', '保留')
  await assert.rejects(config.save([]))
  assert.equal(await readFile(path + '.tmp', 'utf8'), '保留')
})

await test('配置目录被换成链接或文件存在硬链接时拒绝读写', async t => {
  const { project, home, directory, path } = await fixture(t)
  const config = await readMcpConfig(project)
  await symlink(home, directory, 'junction')
  await assert.rejects(readMcpConfig(project))
  await assert.rejects(config.save([docs]))
  assert.deepEqual(await readdir(home), [])
  await unlink(directory)
  await mkdir(directory)
  const other = join(home, 'other.json')
  await writeFile(other, empty)
  await link(other, path)
  await assert.rejects(readMcpConfig(project))
  await assert.rejects(config.save([docs]))
  assert.equal(await readFile(other, 'utf8'), empty)
})
