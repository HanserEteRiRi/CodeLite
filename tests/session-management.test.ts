import assert from 'node:assert/strict'
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { deleteSession, listSessions, openSessionLog, renameSession } from '../src/session-store.ts'

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-management-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, '项目')
  const root = join(base, 'sessions')
  await mkdir(workspace)
  const options = { workspace, root }
  const config = { ...options, model: 'fixture', baseURL: 'https://fixture.invalid' }
  async function save(text: string, model = config.model) {
    const log = await openSessionLog({ ...config, model })
    const checkpoint = { messages: [
      { role: 'user', content: text },
      { role: 'assistant', content: '回答' },
    ] }
    await log.append('begin')
    await log.append('turn', checkpoint)
    const paths = await readdir(root, { recursive: true })
    const path = paths.find(name => name.endsWith(log.id + '.jsonl'))
    assert.ok(path)
    return { log, file: join(root, path), checkpoint }
  }
  const titleOf = async (id: string) =>
    (await listSessions(options)).sessions.find(item => item.id === id)?.title
  return { options, config, save, titleOf }
}

await test('空列表不创建目录，同一工作区跨模型按日志修改时间降序排列', async t => {
  const { options, config, save } = await fixture(t)
  assert.deepEqual(await listSessions(options), { sessions: [], skipped: 0 })
  await assert.rejects(stat(options.root), { code: 'ENOENT' })
  const recent = await save('最近')
  const old = await save('较早', 'other')
  await recent.log.append('begin')
  await utimes(recent.file, 200000, 200000)
  await utimes(old.file, 100000, 100000)
  const workspace = join(options.workspace, '子项目')
  await mkdir(workspace)
  const outside = await openSessionLog({ ...config, workspace })
  await assert.rejects(renameSession(options, outside.id, '越界'))
  await assert.rejects(deleteSession(options, outside.id))
  assert.deepEqual(await listSessions(options), {
    sessions: [
      { id: recent.log.id, title: '最近', updatedAt: 200000000, interrupted: true },
      { id: old.log.id, title: '较早', updatedAt: 100000000, interrupted: false },
    ],
    skipped: 0,
  })
  assert.equal((await listSessions({ ...options, workspace })).sessions[0]?.id, outside.id)
})

await test('默认标题取最新检查点首条用户文本，清理空白和控制字符并按码点截断', async t => {
  const { save, titleOf } = await fixture(t)
  const { log } = await save('旧任务')
  await log.append('summary', { messages: [
    { role: 'user', content: '  新  \u0000 任务' + '🌱'.repeat(57) },
    { role: 'assistant', content: '历史摘要' },
    { role: 'user', content: '追问' },
    { role: 'assistant', content: '回答' },
  ] })
  assert.equal(await titleOf(log.id), '新 任务' + '🌱'.repeat(56))
  await log.append('turn', { messages: [
    { role: 'user', content: '\u202e' },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'read_file', id: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: '不应成为标题' }] },
    { role: 'assistant', content: '回答' },
  ] })
  assert.equal(await titleOf(log.id), '未命名会话')
  await log.append('clear', { messages: [] })
  assert.equal(await titleOf(log.id), '未命名会话')
})

await test('改名不改变日志和恢复内容，删除连同标题清理且保留独立分支', async t => {
  const { options, config, save, titleOf } = await fixture(t)
  const { log, file, checkpoint } = await save('父任务')
  const original = await readFile(file)
  const title = '🌱'.repeat(60)
  await renameSession(options, log.id, title)
  assert.deepEqual(await readFile(file), original)
  const branch = await openSessionLog({ ...config, resume: log.id })
  assert.deepEqual(branch.restored, checkpoint)
  assert.equal(await titleOf(log.id), title)
  assert.equal(await titleOf(branch.id), '父任务')
  await renameSession(options, branch.id, '分支任务')
  await deleteSession(options, log.id)
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await assert.rejects(openSessionLog({ ...config, resume: log.id }))
  assert.equal((await listSessions(options)).sessions.length, 1)
  assert.equal(await titleOf(branch.id), '分支任务')
  assert.deepEqual((await openSessionLog({ ...config, resume: branch.id })).restored, checkpoint)
  // 放回原始日志，验证已删除的标题不会再次出现。
  await writeFile(file, original)
  assert.equal(await titleOf(log.id), '父任务')
})

await test('坏日志单独计数，截断尾行保留上次标题并标记中断', async t => {
  const { options, save } = await fixture(t)
  const good = await save('可恢复')
  const bad = await save('损坏')
  await appendFile(good.file, '{"partial":')
  await appendFile(bad.file, 'bad record\n')
  const { sessions, skipped } = await listSessions(options)
  assert.equal(skipped, 1)
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0]?.id, good.log.id)
  assert.equal(sessions[0]?.title, '可恢复')
  assert.equal(sessions[0]?.interrupted, true)
})

await test('管理操作拒绝非法 ID，非法标题不覆盖已有名称', async t => {
  const { options, save, titleOf } = await fixture(t)
  const { log } = await save('任务')
  await renameSession(options, log.id, '保留')
  for (const id of ['', log.id.slice(0, 8), './' + log.id, '../' + log.id, log.id + '.jsonl']) {
    await assert.rejects(renameSession(options, id, '意外改名'))
    await assert.rejects(deleteSession(options, id))
  }
  for (const title of ['', '   ', '跨\n行', '终端\u001b[31m', '🌱'.repeat(61)]) {
    await assert.rejects(renameSession(options, log.id, title))
  }
  assert.equal(await titleOf(log.id), '保留')
})

await test('管理操作拒绝具有额外硬链接的日志', async t => {
  const { options, save } = await fixture(t)
  const { log, file } = await save('链接任务')
  const original = await readFile(file)
  await link(file, join(options.workspace, 'linked'))
  assert.deepEqual((await listSessions(options)).sessions, [])
  await assert.rejects(renameSession(options, log.id, '改名'))
  await assert.rejects(deleteSession(options, log.id))
  assert.deepEqual(await readFile(file), original)
})

await test('删除确认期间会话更新或改名，保留日志并要求重新选择', async t => {
  const { options, save, titleOf } = await fixture(t)
  const { log, file } = await save('待确认')
  await utimes(file, 100000, 100000)
  const [before] = (await listSessions(options)).sessions
  assert.ok(before)
  await renameSession(options, log.id, '另一个名字')
  await assert.rejects(deleteSession(options, log.id, before))
  const [renamed] = (await listSessions(options)).sessions
  assert.ok(renamed)
  await log.append('begin')
  await assert.rejects(deleteSession(options, log.id, renamed))
  assert.equal(await titleOf(log.id), '另一个名字')
})
