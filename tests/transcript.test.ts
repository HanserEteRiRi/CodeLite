import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type Anthropic from '@anthropic-ai/sdk'
import { openSessionLog, readSessionTranscript } from '../src/session-store.ts'

type Message = Anthropic.MessageParam
type Status = 'success' | 'error' | 'denied' | 'cancelled'

function pair(prompt: string, answer: string): Message[] {
  return [{ role: 'user', content: prompt }, { role: 'assistant', content: answer }]
}

function toolTurn(prompt: string, failed: boolean): Message[] {
  return [
    { role: 'user', content: prompt },
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'same', name: 'read_file', input: { path: 'note.txt' } },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'same', is_error: failed, content: '本地预览' },
    ] },
    { role: 'assistant', content: [{ type: 'text', text: '本轮答复' }] },
  ]
}

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-transcript-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const options = { workspace: join(base, '项目'), root: join(base, 'sessions') }
  await mkdir(options.workspace)
  const config = { ...options, model: 'fixture', baseURL: 'https://fixture.invalid' }
  const log = await openSessionLog(config)
  const [directory] = await readdir(options.root)
  assert.ok(directory)
  const file = join(options.root, directory, log.id + '.jsonl')
  async function turn(messages: Message[], status?: Status) {
    await log.append('begin')
    await log.append('turn', status
      ? { messages, toolStatuses: [{ id: 'same', status }] }
      : { messages })
  }
  const read = (id: string = log.id) => readSessionTranscript(options, id)
  return { log, file, turn, read, options, config }
}

await test('累计快照按轮去重，保留重复提问、摘要和清空之前的历史，查看不写盘', async t => {
  const { log, turn, read, options, file } = await fixture(t)
  const first = pair('重复提问', '第一答')
  const second = pair('重复提问', '第二答')
  await turn(first)
  await turn([...first, ...second])
  await log.append('summary', { messages: [...pair('重复提问', '历史摘要\n摘要正文'), ...second] })
  await log.append('clear', { messages: [] })
  await turn(pair('重新开始', '第三答'))
  const entries = await readdir(options.root, { recursive: true })
  const bytes = await readFile(file)
  const text = await read()
  assert.match(text, /重复提问.*第一答.*重复提问.*第二答.*摘要正文.*清空.*重新开始.*第三答/s)
  assert.equal(text.split('重复提问').length - 1, 2)
  for (const marker of ['第一答', '第二答', '摘要正文', '第三答']) {
    assert.equal(text.split(marker).length - 1, 1)
  }
  assert.deepEqual(await readFile(file), bytes)
  assert.deepEqual(await readdir(options.root, { recursive: true }), entries)
})

await test('恢复分支的初始检查点一次展示继承的多轮对话', async t => {
  const { log, config, turn, read } = await fixture(t)
  const first = pair('初始任务', '初始回应')
  await turn(first)
  await turn([...first, ...pair('后续任务', '后续回应')])
  const branch = await openSessionLog({ ...config, resume: log.id })
  assert.match(await read(branch.id), /初始任务.*初始回应.*后续任务.*后续回应/s)
})

await test('旧日志的工具结果只按 is_error 区分成功和未成功', async t => {
  const { turn, read } = await fixture(t)
  const first = toolTurn('旧一', false)
  await turn(first)
  await turn([...first, ...toolTurn('旧二', true)])
  const text = await read()
  assert.match(text, /旧一.*read_file.*成功.*本轮答复.*旧二.*read_file.*未成功.*本轮答复/s)
  assert.equal(text.split('未成功').length - 1, 1)
  assert.equal(text.split('本地预览').length - 1, 2)
})

await test('不同轮复用调用 ID 时按各轮记录展示工具状态', async t => {
  const { turn, read } = await fixture(t)
  const history: Message[] = []
  for (const status of ['success', 'error', 'denied', 'cancelled'] as const) {
    history.push(...toolTurn('请求' + String(history.length), status !== 'success'))
    await turn(history, status)
  }
  const text = await read()
  assert.match(text, /请求0.*成功.*请求4.*失败.*请求8.*拒绝.*请求12.*取消/s)
  assert.doesNotMatch(text, /未成功/)
  assert.equal(text.split('本轮答复').length - 1, 4)
})

await test('未配对的开始记录和截断尾行均标记中断，不泄露残片', async t => {
  for (const partial of [true, false]) {
    const { log, file, turn, read } = await fixture(t)
    await turn(pair('完整任务', '完整回答'))
    if (partial) await appendFile(file, '{"残片":')
    else await log.append('begin')
    const text = await read()
    assert.match(text, /完整回答/)
    assert.match(text, /未完成|结果未知/)
    assert.doesNotMatch(text, /残片/)
  }
})

await test('查看时清理终端控制符和双向字符', async t => {
  const { turn, read } = await fixture(t)
  await turn(pair('\u001b[31m问题\u001b[0m\u202e', '回复\u2066内容\u2069'))
  const text = await read()
  assert.match(text, /问题.*回复.*内容/s)
  for (const unsafe of ['\u001b', '\u202e', '\u2066', '\u2069']) {
    assert.ok(!text.includes(unsafe))
  }
})

await test('已取消回合保留未决工具，不覆盖恢复用的完整检查点', async t => {
  const { log, config, turn, read, file } = await fixture(t)
  const messages = pair('上次任务', '上次进度')
  await turn(messages)
  await log.append('begin')
  await log.append('stopped', {
    status: 'cancelled', reason: '用户中断',
    tools: [{ id: 'call', name: 'run_command', status: 'unresolved' }],
  })
  const shown = await read()
  assert.match(shown, /上次进度.*回合取消.*用户中断.*run_command.*结果未知/s)
  assert.doesNotMatch(shown, /成功|回合未完成/)
  const child = await openSessionLog({ ...config, resume: log.id })
  assert.deepEqual(child.restored, { messages })
  assert.equal(child.interrupted, true)
  await appendFile(file, '{"partial":')
  assert.match(await read(), /回合取消.*回合未完成/s)
})

await test('工具结果与附加状态冲突时拒绝展示', async t => {
  const { turn, read } = await fixture(t)
  await turn(toolTurn('工具读取失败', true), 'success')
  await assert.rejects(read())
})

await test('拒绝非法 ID、跨工作区访问和中间记录损坏的日志', async t => {
  const { log, file, turn, read, options } = await fixture(t)
  await turn(pair('前置任务', '前置回应'))
  for (const id of ['', './' + log.id, log.id.slice(0, 8), log.id + '.jsonl']) {
    await assert.rejects(read(id))
  }
  const workspace = join(options.workspace, '其他项目')
  await mkdir(workspace)
  await assert.rejects(readSessionTranscript({ ...options, workspace }, log.id))
  await appendFile(file, '损坏记录\n')
  await turn(pair('后续任务', '后续回应'))
  await assert.rejects(read())
})

await test('中断时保留已知状态，截断的结束记录保持结果未知', async t => {
  const { log, file, read } = await fixture(t)
  await log.append('begin')
  for (const status of ['success', 'error', 'denied', 'cancelled']) {
    await log.append('tool-start', { id: status, name: 'read_file' })
    await log.append('tool-end', { id: status, status })
  }
  const known = await read()
  assert.match(known, /回合未完成.*read_file \[success\]（成功）.*\[error\]（失败）.*\[denied\]（拒绝）.*\[cancelled\]（取消）/s)
  assert.doesNotMatch(known, /结果未知/)
  await log.append('tool-start', { id: '最后\u202e', name: '\u001b[31mrun_command\n' })
  const pending = await read()
  assert.match(pending, /\[cancelled\]（取消）.*run_command +\[最后\]（结果未知）/s)
  await appendFile(file, '{"type":"tool-end","checkpoint":{"id":"最后","status":"success"')
  assert.equal(await read(), pending)
})

await test('完整回合与停止记录取代临时工具记录，保留未执行的取消项', async t => {
  const { log, read } = await fixture(t)
  const call = { id: 'same', name: 'read_file' }
  const result = { id: 'same', status: 'denied' }
  await log.append('begin')
  await log.append('tool-start', call)
  await log.append('tool-end', result)
  await log.append('turn', { messages: toolTurn('读文件', true), toolStatuses: [result] })
  await log.append('begin')
  await log.append('tool-start', call)
  await log.append('stopped', {
    status: 'cancelled', reason: '中断',
    tools: [{ ...call, status: 'unresolved' }, { id: 'skip', name: 'write_file', status: 'cancelled' }],
  })
  const shown = await read()
  assert.match(shown, /拒绝.*本地预览.*回合取消.*结果未知.*write_file.*取消/s)
  assert.doesNotMatch(shown, /未完成/)
  assert.equal(shown.match(/拒绝|结果未知/g)?.length, 2)
})
