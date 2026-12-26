import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { listSessions, openSessionLog, readSessionTranscript } from '../src/session-store.ts'

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-session-test-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, '项目')
  const root = join(base, 'sessions')
  await mkdir(workspace)
  const options = { workspace, root, model: 'fixture-model', baseURL: 'https://fixture.invalid' }
  const log = await openSessionLog(options)
  const [directory] = await readdir(root)
  assert.ok(directory)
  const file = join(root, directory, log.id + '.jsonl')
  const resume = (id: string = log.id) => openSessionLog({ ...options, resume: id })
  return { log, file, options, resume }
}

await test('恢复时创建独立分支，后续回合不改写父日志', async t => {
  const { log, file, resume } = await fixture(t)
  assert.equal(log.restored, undefined)
  assert.equal(log.interrupted, false)
  const first = { messages: ['原始任务', '首次回答'] }
  await log.append('begin')
  await log.append('turn', first)
  const original = await readFile(file)
  const branch = await resume()
  assert.notEqual(branch.id, log.id)
  assert.deepEqual(branch.restored, first)
  assert.equal(branch.interrupted, false)
  assert.deepEqual((await resume(branch.id)).restored, first)
  const next = { messages: [...first.messages, '新问题', '新回答'] }
  await branch.append('begin')
  await branch.append('turn', next)
  assert.deepEqual((await resume(branch.id)).restored, next)
  assert.deepEqual((await resume()).restored, first)
  assert.deepEqual(await readFile(file), original)
})

await test('摘要和清空操作分别成为最新可恢复的检查点', async t => {
  const { log, resume } = await fixture(t)
  await log.append('begin')
  await log.append('turn', { messages: ['旧内容'] })
  const summary = { messages: ['历史摘要', '近期内容'] }
  await log.append('summary', summary)
  assert.deepEqual((await resume()).restored, summary)
  const cleared = { messages: [] }
  await log.append('clear', cleared)
  const branch = await resume()
  assert.deepEqual(branch.restored, cleared)
  assert.equal(branch.interrupted, false)
})

await test('未完成的回合或截断尾行只恢复上一个完整检查点并报告中断', async t => {
  for (const interruptedBy of ['begin', 'partial']) {
    const { log, file, resume } = await fixture(t)
    const checkpoint = { messages: ['已完成'] }
    await log.append('begin')
    await log.append('turn', checkpoint)
    if (interruptedBy === 'begin') await log.append('begin')
    else await appendFile(file, '{"incomplete":')
    const original = await readFile(file)
    const branch = await resume()
    assert.equal(branch.interrupted, true)
    assert.deepEqual(branch.restored, checkpoint)
    assert.deepEqual(await readFile(file), original)
  }
})

await test('拒绝非法会话 ID、不同工作区、模型或服务地址', async t => {
  const { options, log, resume } = await fixture(t)
  const other = join(options.workspace, 'other')
  await mkdir(other)
  for (const id of ['bad-id', '../' + log.id, log.id + '.jsonl']) {
    await assert.rejects(resume(id))
  }
  for (const change of [{ workspace: other }, { model: 'other' }, { baseURL: 'https://other.invalid' }]) {
    await assert.rejects(openSessionLog({ ...options, ...change, resume: log.id }))
  }
})

await test('默认协议和显式 Anthropic 兼容旧版 v1 会话指纹', async t => {
  const { options, log, file, resume } = await fixture(t)
  const legacy = createHash('sha256').update(JSON.stringify([options.model, options.baseURL])).digest('hex')
  const header = await readFile(file, 'utf8')
  assert.ok(header.includes('"version":1'))
  assert.ok(header.includes(`"fingerprint":"${legacy}"`))
  const checkpoint = { messages: ['原始任务'] }
  await log.append('turn', checkpoint)
  const branch = await openSessionLog({ ...options, provider: 'anthropic', resume: log.id })
  assert.deepEqual(branch.restored, checkpoint)
  assert.deepEqual((await resume(branch.id)).restored, checkpoint)
  await assert.rejects(openSessionLog({ ...options, provider: 'fixture-a', resume: log.id }))
})

await test('相同模型和地址仅允许同协议恢复，文件头不暴露配置', async t => {
  const { options, file, resume } = await fixture(t)
  const provider = 'fixture-a'
  const log = await openSessionLog({ ...options, provider })
  const header = await readFile(join(dirname(file), log.id + '.jsonl'), 'utf8')
  for (const value of [provider, options.model, options.baseURL]) assert.ok(!header.includes(value))
  const checkpoint = { messages: ['原始任务'] }
  await log.append('turn', checkpoint)
  const branch = await openSessionLog({ ...options, provider, resume: log.id })
  assert.deepEqual(branch.restored, checkpoint)
  await assert.rejects(resume(log.id))
  await assert.rejects(openSessionLog({ ...options, provider: 'fixture-b', resume: log.id }))
})

await test('中间记录损坏时即使后面有完整检查点也拒绝恢复', async t => {
  const { log, file, resume } = await fixture(t)
  await log.append('begin')
  await log.append('turn', { messages: ['首次回答'] })
  await appendFile(file, '损坏的记录\n')
  await log.append('begin')
  await log.append('turn', { messages: ['另一次回答'] })
  await assert.rejects(resume())
})

await test('删除完整的中间记录或改动有效 JSON 后拒绝恢复', async t => {
  const { log, file, resume } = await fixture(t)
  await log.append('begin')
  await log.append('turn', { messages: ['内容'] })
  const original = await readFile(file, 'utf8')
  await writeFile(file, original.replace('内容', '改写'))
  await assert.rejects(resume())
  await writeFile(file, original.split('\n').toSpliced(1, 1).join('\n'))
  await assert.rejects(resume())
})

await test('工具开始及结束均不提交回合，恢复和列表只使用上一个检查点', async t => {
  const { log, resume, options } = await fixture(t)
  const checkpoint = { messages: [{ role: 'user', content: '旧标题' }] }
  await log.append('turn', checkpoint)
  await log.append('begin')
  await log.append('tool-start', { id: 'one', name: 'write_file' })
  for (const ended of [false, true]) {
    if (ended) await log.append('tool-end', { id: 'one', status: 'success' })
    const entry = (await listSessions(options)).sessions.find(row => row.id === log.id)
    assert.equal(entry?.title, '旧标题')
    assert.equal(entry?.interrupted, true)
    const branch = await resume()
    assert.deepEqual(branch.restored, checkpoint)
    assert.equal(branch.interrupted, true)
  }
})

await test('仅接受本轮逐个配对的工具记录，拒绝重复、额外字段和冲突状态', async t => {
  const { log, file, resume } = await fixture(t)
  const call = { id: 'a', name: 'write_file' }
  const result = { id: 'a', status: 'success' }
  await assert.rejects(log.append('tool-start', call))
  await log.append('begin')
  await assert.rejects(log.append('tool-end', result))
  for (const invalid of [{ ...call, id: ' ' }, { ...call, name: 0 }, { ...call, input: '私密内容' }]) {
    await assert.rejects(log.append('tool-start', invalid), /^Error: 无法读写会话日志[^私]+$/)
  }
  await log.append('tool-start', call)
  await assert.rejects(log.append('tool-start', { ...call, id: 'b' }))
  await assert.rejects(log.append('turn', { toolStatuses: [result] }))
  for (const invalid of [{ ...result, id: 'b' }, { ...result, output: '私密内容' },
    { ...result, status: 'unresolved' }, { ...result, status: 'constructor' }]) {
    await assert.rejects(log.append('tool-end', invalid))
  }
  await log.append('tool-end', result)
  await assert.rejects(log.append('tool-end', result))
  await assert.rejects(log.append('tool-start', call))
  await assert.rejects(log.append('turn', { toolStatuses: [{ ...result, status: 'error' }] }))
  await log.append('turn', { toolStatuses: [result] })
  await log.append('begin')
  await log.append('tool-start', call)
  assert.equal((await resume()).interrupted, true)
  assert.doesNotMatch(await readFile(file, 'utf8'), /私密内容/)
})

await test('校验和正确但调用 ID 不配对的记录也不能恢复或展示', async t => {
  const { log, file, resume, options } = await fixture(t)
  await log.append('begin')
  await log.append('tool-start', { id: 'a', name: 'read_file' })
  const data = { sequence: 3, type: 'tool-end', checkpoint: { id: '私密内容', status: 'error' } }
  const checksum = createHash('sha256').update(log.id + JSON.stringify(data)).digest('hex')
  await appendFile(file, JSON.stringify({ ...data, checksum }) + '\n')
  await assert.rejects(resume(), /^Error: 无法读写会话日志[^私]+$/)
  await assert.rejects(readSessionTranscript(options, log.id), /^Error: 无法读写会话日志[^私]+$/)
  assert.deepEqual(await listSessions(options), { sessions: [], skipped: 1 })
})
