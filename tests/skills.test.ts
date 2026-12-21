import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { discoverSkills } from '../src/skills.ts'
import { createSkillTools } from '../src/tools/load-skill.ts'

const secret = '私有技能正文'

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-skills-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, '临时项目')
  const home = join(base, '临时用户')
  await mkdir(workspace)
  await mkdir(home)
  const directory = (name: string, root = workspace) => join(root, '.code-lite', 'skills', name)
  async function save(name: string, content: string, root = workspace) {
    const dir = directory(name, root)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'SKILL.md')
    await writeFile(file, content)
    return file
  }
  const discover = () => discoverSkills(workspace, home)
  return { base, home, directory, save, discover }
}

async function rejectSafely(result: Promise<string>) {
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.ok(error.message.trim())
    assert.doesNotMatch(error.message, /codelite-skills-|临时项目|临时用户|私有技能正文/)
    return true
  })
}

await test('两个技能目录均不存在时返回空目录，按名加载拒绝未知项', async t => {
  const { discover } = await fixture(t)
  const catalog = await discover()
  assert.deepEqual(catalog.entries, [])
  assert.equal(catalog.skipped, 0)
  await rejectSafely(catalog.load('missing'))
})

await test('技能状态只读本轮记录，文件变化导致加载失败时不能申请资料', async t => {
  const { save, discover } = await fixture(t)
  const file = await save('review', secret)
  const catalog = await discover()
  let confirmations = 0
  const skills = createSkillTools({ catalog, confirm() { confirmations++; return Promise.resolve(true) } })
  const [load, reference] = skills.tools
  assert.ok(load && reference)
  await writeFile(file, '内容已变更')
  assert.deepEqual(skills.status(), {
    skipped: 0, entries: [{ scope: 'project', name: 'review', state: 'idle' }],
  })
  assert.equal(confirmations, 0)
  await load.execute({ name: 'review' })
  assert.equal(skills.status().entries[0]?.state, 'failed')
  assert.doesNotMatch(JSON.stringify(skills.status()), /私有技能正文|内容已变更|临时项目/)
  await reference.execute({ name: 'review', path: 'references/guide.md' })
  assert.equal(confirmations, 1)
})

await test('同一轮内再次拒绝不抹去已加载事实，重置后必须重新加载正文', async t => {
  const { save, discover } = await fixture(t)
  await save('review', secret)
  let approvals = 0
  const skills = createSkillTools({
    catalog: await discover(), confirm: () => Promise.resolve(++approvals === 1),
  })
  const [load, reference] = skills.tools
  assert.ok(load && reference)
  await load.execute({ name: 'review' })
  await load.execute({ name: 'review' })
  assert.equal(skills.status().entries[0]?.state, 'loaded')
  skills.reset()
  assert.equal(skills.status().entries[0]?.state, 'idle')
  await reference.execute({ name: 'review', path: 'references/guide.md' })
  assert.equal(approvals, 2)
})

await test('项目技能覆盖同名用户技能，其余用户技能可用，按名称排序且目录不含正文', async t => {
  const { home, save, discover } = await fixture(t)
  const project = '---\r\nname: review\r\ndescription: 项目审查\r\n---\r\n  ' + secret + '\r\n'
  const user = '---\ndescription: 用户检查\n---\n' + secret
  await save('review', '用户旧版', home)
  await save('review', project)
  await save('z_notes', secret)
  await save('a-check', user, home)
  const catalog = await discover()
  assert.deepEqual(catalog.entries, [
    { name: 'a-check', description: '用户检查', scope: 'user' },
    { name: 'review', description: '项目审查', scope: 'project' },
    { name: 'z_notes', description: '未提供描述', scope: 'project' },
  ])
  assert.equal(await catalog.load('review'), project)
  assert.equal(await catalog.load('a-check'), user)
  assert.equal(await catalog.load('z_notes'), secret)
  for (const name of ['rev', 'Review', 'review ', '../review', './review', 'review/SKILL.md']) {
    await rejectSafely(catalog.load(name))
  }
})

await test('不合法目录名和不匹配的前置名称逐项跳过，保留合法 64 字符名称', async t => {
  const { save, discover } = await fixture(t)
  const valid = '0' + 'a'.repeat(63)
  const invalid = ['Upper', '-start', '_start', 'bad.name', 'a'.repeat(65)]
  for (const name of invalid) await save(name, secret)
  await save('mismatch', '---\nname: different\n---\n' + secret)
  await save(valid, '---\nname: ' + valid + '\n---\n' + secret)
  const catalog = await discover()
  assert.equal(catalog.skipped, invalid.length + 1)
  assert.deepEqual(catalog.entries, [{ name: valid, description: '未提供描述', scope: 'project' }])
  for (const name of [...invalid, 'mismatch', 'different']) await rejectSafely(catalog.load(name))
})

await test('按 UTF-8 字节接受 32768 字节，超一字节跳过且不能加载', async t => {
  const { save, discover } = await fixture(t)
  const content = '界'.repeat(10922) + 'ab'
  assert.equal(Buffer.byteLength(content), 32768)
  await save('exact', content)
  await save('oversized', content + 'x')
  const catalog = await discover()
  assert.equal(catalog.skipped, 1)
  assert.deepEqual(catalog.entries.map(entry => entry.name), ['exact'])
  assert.equal(await catalog.load('exact'), content)
  await rejectSafely(catalog.load('oversized'))
})

await test('发现后正文等长变化拒绝加载，不自动改用同名用户技能', async t => {
  const { home, save, discover } = await fixture(t)
  await save('check', '备用正文', home)
  const file = await save('check', secret + '甲')
  const catalog = await discover()
  await writeFile(file, secret + '乙')
  await rejectSafely(catalog.load('check'))
  assert.equal(await (await discover()).load('check'), secret + '乙')
})

await test('不跟随技能目录链接或读取硬链接文件', async t => {
  const { base, directory, save, discover } = await fixture(t)
  const outside = join(base, '外部目录')
  await mkdir(outside)
  const target = join(outside, 'SKILL.md')
  await writeFile(target, secret)
  await save('safe', '可用技能')
  await symlink(outside, directory('redirect'), process.platform === 'win32' ? 'junction' : 'dir')
  await mkdir(directory('hard'))
  await link(target, join(directory('hard'), 'SKILL.md'))
  const catalog = await discover()
  assert.deepEqual(catalog.entries.map(entry => entry.name), ['safe'])
  await rejectSafely(catalog.load('redirect'))
  await rejectSafely(catalog.load('hard'))
})

await test('跳过空文件、错误前置区和不可安全展示的简介，不从正文推断描述', async t => {
  const { save, discover } = await fixture(t)
  const invalid = [
    '  ', '---\nname: missing\n', '---\ndescription: 缺正文\n---\n  ',
    '---\ndescription: >\n  多行\n---\n正文', '---\ndescription: 屏幕\u001b[2J\n---\n正文',
    '---\ndescription: 方向\u202e\n---\n正文', '---\ndescription: 重复\ndescription: 字段\n---\n正文',
    '---\ndescription: ' + '字'.repeat(257) + '\n---\n正文',
  ]
  for (const [i, text] of invalid.entries()) await save('bad' + i, text)
  await save('quoted', '---\nname: "quoted"\ndescription: "复核入口"\n---\n' + secret)
  await save('plain', '# ' + secret)
  const catalog = await discover()
  assert.equal(catalog.skipped, invalid.length)
  assert.deepEqual(catalog.entries.map(item => item.description), ['未提供描述', '复核入口'])
  assert.ok(!JSON.stringify(catalog.entries).includes(secret))
})

await test('参考资料限定在本包 references 内，拒绝越界、链接、二进制、超长内容和主文件变化', async t => {
  const { home, save, directory, discover } = await fixture(t)
  const main = await save('review', '入口')
  const refs = join(directory('review'), 'references')
  await mkdir(join(refs, '细节'), { recursive: true })
  await writeFile(join(refs, '细节', 'guide.md'), secret)
  await writeFile(join(refs, 'binary'), Buffer.from([0, 255]))
  await writeFile(join(refs, 'large'), 'a'.repeat(32769))
  await writeFile(join(home, 'external'), secret)
  await link(join(home, 'external'), join(refs, 'hard'))
  await symlink(home, join(refs, 'link'), 'junction')
  const catalog = await discover()
  const read = (path: string) => catalog.load('review', path)
  const guide = 'references/细节/guide.md'
  assert.equal(await read(guide), secret)
  assert.doesNotMatch(JSON.stringify(catalog.entries), /guide|细节|私有技能正文/)
  for (const path of [
    'references/../SKILL.md', 'references//细节/guide.md', 'references/细节/./guide.md',
    'references\\细节\\guide.md', 'references/hard', 'references/link/external', 'references/binary',
    'references/large', 'references/细节/guide.md:extra', 'scripts/run.js', 'assets/data', '/etc/example',
  ]) await rejectSafely(read(path))
  await writeFile(main, '变更')
  await rejectSafely(read(guide))
})
