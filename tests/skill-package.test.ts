import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { prepareSkillChange } from '../src/skill-package.ts'
import { discoverSkills } from '../src/skills.ts'

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-package-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const project = join(base, '项目')
  const home = join(base, '用户')
  const source = join(base, 'review')
  for (const dir of [project, home, source]) await mkdir(dir)
  const manifest = join(source, 'SKILL.md')
  await writeFile(manifest, '项目版')
  const target = join(project, '.code-lite', 'skills', 'review')
  const add = () => prepareSkillChange(project, { action: 'add', source })
  const remove = () => prepareSkillChange(project, { action: 'remove', name: 'review' })
  return { base, project, home, source, manifest, target, add, remove }
}

await test('从 SKILL.md 预览整个包，确认后原样复制附件和空目录，不运行脚本', async t => {
  const { base, project, source, manifest, target, remove } = await fixture(t)
  const marker = join(base, 'executed')
  const files: Record<string, Buffer> = {
    'SKILL.md': Buffer.from('项目版'),
    'references/细节/example.md': Buffer.from('示例'),
    'scripts/run.cjs': Buffer.from(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`),
    'assets/data.bin': Buffer.from([0, 255, 128, 10]),
  }
  for (const [path, data] of Object.entries(files)) {
    await mkdir(dirname(join(source, path)), { recursive: true })
    await writeFile(join(source, path), data)
  }
  await mkdir(join(source, 'empty'))
  const plan = await prepareSkillChange(project, { action: 'add', source: manifest })
  assert.equal(plan.name, 'review')
  assert.deepEqual([...plan.files].sort(), Object.keys(files).sort())
  assert.equal(plan.bytes, Object.values(files).reduce((sum, data) => sum + data.length, 0))
  assert.deepEqual(await readdir(project), [])
  await plan.apply()
  const deletion = await remove()
  assert.deepEqual([...deletion.files].sort(), Object.keys(files).sort())
  assert.equal(deletion.bytes, plan.bytes)
  for (const [path, data] of Object.entries(files)) {
    assert.deepEqual(await readFile(join(target, path)), data)
  }
  assert.deepEqual(await readdir(join(target, 'empty')), [])
  await deletion.apply()
  await assert.rejects(readdir(target), { code: 'ENOENT' })
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  assert.equal(await readFile(manifest, 'utf8'), '项目版')
})

await test('项目优先，卸载项目包后恢复同名用户包', async t => {
  const { project, home, source, manifest, add, remove } = await fixture(t)
  await (await add()).apply()
  await writeFile(manifest, '用户版')
  await (await prepareSkillChange(home, { action: 'add', source })).apply()
  const load = async () => (await discoverSkills(project, home)).load('review')
  assert.equal(await load(), '项目版')
  await (await remove()).apply()
  await assert.rejects(remove())
  assert.equal(await load(), '用户版')
})

await test('名称覆盖须匹配前置元数据，安装和卸载均拒绝非法名称', async t => {
  const { project, source, manifest, add } = await fixture(t)
  for (const name of ['', '../review', 'A', 'a'.repeat(65)]) {
    await assert.rejects(prepareSkillChange(project, { action: 'add', source, name }))
    await assert.rejects(prepareSkillChange(project, { action: 'remove', name }))
  }
  const content = '---\nname: renamed\n---\n正文'
  await writeFile(manifest, content)
  await assert.rejects(add())
  const plan = await prepareSkillChange(project, { action: 'add', source, name: 'renamed' })
  assert.equal(plan.name, 'renamed')
  await plan.apply()
  assert.equal(await readFile(join(project, '.code-lite', 'skills', 'renamed', 'SKILL.md'), 'utf8'), content)
})

await test('预览前后出现同名目录都拒绝覆盖', async t => {
  const { target, add } = await fixture(t)
  const plan = await add()
  await mkdir(target, { recursive: true })
  const keep = join(target, 'keep')
  await writeFile(keep, '保留')
  await assert.rejects(plan.apply())
  await assert.rejects(add())
  assert.deepEqual(await readdir(target), ['keep'])
  assert.equal(await readFile(keep, 'utf8'), '保留')
})

await test('安装和卸载确认时重新检查等长附件内容', async t => {
  const { source, target, add, remove } = await fixture(t)
  await writeFile(join(source, 'note'), 'one')
  const plan = await add()
  await writeFile(join(source, 'note'), 'two')
  await assert.rejects(plan.apply())
  await assert.rejects(readdir(target), { code: 'ENOENT' })
  await (await add()).apply()
  const deletion = await remove()
  await writeFile(join(target, 'note'), 'new')
  await assert.rejects(deletion.apply())
  assert.equal(await readFile(join(target, 'note'), 'utf8'), 'new')
})

await test('拒绝目标嵌在源目录中，预览不创建安装目录', async t => {
  const { source } = await fixture(t)
  await assert.rejects(prepareSkillChange(source, { action: 'add', source }))
  assert.deepEqual(await readdir(source), ['SKILL.md'])
})

await test('拒绝包内硬链接', async t => {
  const { base, source, add } = await fixture(t)
  const outside = join(base, 'outside')
  await writeFile(outside, '外部')
  await link(outside, join(source, 'linked'))
  await assert.rejects(add())
})

await test('预览限制整个包的总字节数与嵌套深度，超限时不写目标', async t => {
  const { project, source, add } = await fixture(t)
  const depth = join(source, ...Array<string>(11).fill('nested'))
  await mkdir(depth, { recursive: true })
  const file = join(depth, 'payload')
  const limit = 16 * 1024 * 1024
  await writeFile(file, '')
  await truncate(file, limit - Buffer.byteLength('项目版'))
  assert.equal((await add()).bytes, limit)
  await truncate(file, limit)
  await assert.rejects(add(), /16 MiB/)
  await truncate(file, 0)
  await mkdir(join(depth, 'deeper'))
  await writeFile(join(depth, 'deeper', 'extra'), '')
  await assert.rejects(add(), /12 层/)
  assert.deepEqual(await readdir(project), [])
})

await test('安装和卸载均拒绝跟随目录链接', async t => {
  const { source, target, home, add, remove } = await fixture(t)
  await symlink(home, join(source, 'linked'), 'junction')
  await assert.rejects(add())
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'SKILL.md'), '正文')
  await symlink(home, join(target, 'linked'), 'junction')
  await assert.rejects(remove())
})
