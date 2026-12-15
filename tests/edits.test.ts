import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runAgentTurn, type AgentOptions } from '../src/core/agent.ts'
import type { EditReview, ReviewEdit } from '../src/core/approval.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import { createToolRegistry } from '../src/core/tools.ts'
import { replayTurn, type ToolCall } from '../src/core/turn.ts'
import { atomicWrite } from '../src/tools/atomic-write.ts'
import { createFileTools } from '../src/tools/files.ts'

const path = '文本.txt'

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'codelite-edits-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  await mkdir(root)
  const file = join(root, path)
  const { executeTool } = createToolRegistry(await createFileTools(root))
  const reviews: EditReview[] = []
  const allow: ReviewEdit = request => {
    reviews.push(request)
    return Promise.resolve({ requestId: request.requestId, decision: 'once' })
  }
  let round = 0
  async function run(
    name: string, input: ToolCall['input'],
    options: Pick<AgentOptions, 'reviewEdit' | 'signal'> = { reviewEdit: allow },
  ) {
    const model = createMockModel([
      { type: 'tools', calls: [{ id: 'A', name, input }] },
      { type: 'final', text: '结束' },
    ])
    const events = await runAgentTurn({
      turnId: String(++round), userMessage: '修改文件', model, executeTool, ...options,
    })
    const turn = replayTurn(events)
    const result = turn.tools[0]
    assert.ok(result)
    return { ...result, turnStatus: turn.status }
  }
  return { temp, root, file, run, reviews, allow }
}

await test('默认拒绝时不创建父目录，允许后可新建空文件和覆盖，内容不变时跳过审批', async t => {
  const { root, run, reviews } = await fixture(t)
  const input = { path: 'a/b/new.txt', content: '' }
  assert.equal((await run('write_file', input, {})).status, 'denied')
  assert.deepEqual(await readdir(root), [])
  assert.equal((await run('write_file', input)).status, 'success')
  const target = join(root, input.path)
  assert.equal(await readFile(target, 'utf8'), '')
  const update = { ...input, content: '新内容' }
  assert.equal((await run('write_file', update)).status, 'success')
  assert.equal((await run('write_file', update)).status, 'success')
  assert.deepEqual(reviews.map(r => [r.before, r.after]), [[null, ''], ['', '新内容']])
  assert.equal(await readFile(target, 'utf8'), '新内容')
  assert.deepEqual(await readdir(join(root, 'a/b')), ['new.txt'])
})

await test('edit_file 精确替换首项或全部，替换文本中的美元符号保持原义', async t => {
  const { file, run } = await fixture(t)
  await writeFile(file, '甲.甲.甲.')
  const input = { path, search: '甲.', replace: '$&' }
  assert.equal((await run('edit_file', input)).status, 'success')
  assert.equal(await readFile(file, 'utf8'), '$&甲.甲.')
  assert.equal((await run('edit_file', { ...input, replaceAll: true })).status, 'success')
  assert.equal(await readFile(file, 'utf8'), '$&$&$&')
})

await test('T2 批量替换失败报告序号且不部分写入，成功时只审批一次合并差异', async t => {
  const { root, file, run, reviews } = await fixture(t)
  await writeFile(file, '甲乙甲')
  const first = { search: '甲', replace: '一' }
  const failed = await run('patch_file', { path, replacements: [first, { search: '丙', replace: '三' }] })
  assert.equal(failed.status, 'error')
  assert.match(failed.output, /2/)
  assert.equal(await readFile(file, 'utf8'), '甲乙甲')
  assert.equal(reviews.length, 0)
  const replacements = [first, { search: '一乙', replace: '二' }]
  assert.equal((await run('patch_file', { path, replacements })).status, 'success')
  assert.equal(await readFile(file, 'utf8'), '二甲')
  assert.equal(reviews.length, 1)
  const diff = reviews[0]?.diff ?? ''
  assert.match(diff, /^@@ /m)
  assert.match(diff, /^-甲乙甲$/m)
  assert.match(diff, /^\+二甲$/m)
  assert.deepEqual(await readdir(root), [path])
})

await test('T3 首轮单次允许，次轮拒绝后保留第一次修改', async t => {
  const { file, run, reviews } = await fixture(t)
  await writeFile(file, '甲乙甲')
  const input = { path, search: '甲', replace: '一' }
  assert.equal((await run('edit_file', input)).status, 'success')
  const next = await run('edit_file', input, {
    reviewEdit(request) {
      reviews.push(request)
      return Promise.resolve({ requestId: request.requestId, decision: 'deny' })
    },
  })
  assert.equal(next.status, 'denied')
  assert.deepEqual(reviews.map(r => r.after), ['一乙甲', '一乙一'])
  assert.equal(await readFile(file, 'utf8'), '一乙甲')
})

await test('审批期间发生外部修改或取消时不覆盖文件，不遗留临时文件', async t => {
  const { root, file, run, allow } = await fixture(t)
  await writeFile(file, '原文')
  const input = { path, content: '候选' }
  const conflict = await run('write_file', input, {
    async reviewEdit(request) {
      await writeFile(file, '外部修改')
      return allow(request)
    },
  })
  assert.equal(conflict.status, 'error')
  const controller = new AbortController()
  const cancelled = await run('write_file', input, {
    signal: controller.signal,
    reviewEdit(request) {
      controller.abort()
      return allow(request)
    },
  })
  assert.equal(cancelled.turnStatus, 'cancelled')
  assert.equal(await readFile(file, 'utf8'), '外部修改')
  assert.deepEqual(await readdir(root), [path])
})

await test('越界路径、外部目录链接和无效参数均在审批前拦截', async t => {
  const { root, temp, run, reviews } = await fixture(t)
  const outside = join(temp, 'outside')
  await mkdir(outside)
  await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const target of ['../outside/new', join(outside, 'new'), 'link/new']) {
    assert.equal((await run('write_file', { path: target, content: '内容' })).status, 'denied')
  }
  assert.equal((await run('write_file', { path, content: 1 })).status, 'error')
  assert.equal((await run('edit_file', { path, search: '', replace: 'x' })).status, 'error')
  assert.equal((await run('patch_file', { path, replacements: [] })).status, 'error')
  assert.equal(reviews.length, 0)
  assert.deepEqual(await readdir(outside), [])
})

await test('暂存后原文件变化时拒绝覆盖并清理临时文件', async t => {
  const { root, file } = await fixture(t)
  const edit = { target: file, before: '原文', after: '候选' }
  await writeFile(file, edit.before)
  let changed = false
  async function verify() {
    if (!changed && (await readdir(root)).some(name => name !== path)) {
      await writeFile(file, '外部修改')
      changed = true
    }
  }
  await assert.rejects(atomicWrite(edit, verify), /内容已变化/)
  assert.ok(changed)
  assert.equal(await readFile(file, 'utf8'), '外部修改')
  assert.deepEqual(await readdir(root), [path])
})
