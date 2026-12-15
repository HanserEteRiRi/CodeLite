import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAgentTurn } from '../src/core/agent.ts'
import { createApprovalSession, type Edit, type EditReview, type ReviewEdit } from '../src/core/approval.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import { createToolRegistry, defineTool } from '../src/core/tools.ts'
import { replayTurn } from '../src/core/turn.ts'

const turnId = 't1'
const edit: Edit = { target: '/a', before: null, after: '新内容' }

function memory() {
  const files = new Map<string, string>()
  const commits: Edit[] = []
  const read = (target: string) => Promise.resolve(files.get(target) ?? null)
  function commit(change: Edit) {
    commits.push(change)
    files.set(change.target, change.after)
    return Promise.resolve()
  }
  const tool = defineTool({
    name: 'edit',
    description: '修改内存文件',
    parse: ({ target }) => typeof target === 'string' ? target : undefined,
    run(target, _signal, { applyEdit }) {
      const before = files.get(target) ?? null
      return applyEdit({ target, before, after: (before ?? '') + '甲' }, read, commit)
    },
  })
  const { executeTool } = createToolRegistry([tool])
  async function run(targets: string[], reviewEdit: ReviewEdit, signal = new AbortController().signal) {
    const calls = targets.map((target, i) => ({ id: String(i), name: 'edit', input: { target } }))
    const model = createMockModel([{ type: 'tools', calls }, { type: 'final', text: '结束' }])
    return replayTurn(await runAgentTurn({
      turnId, userMessage: '修改', model, executeTool, reviewEdit, signal,
    }))
  }
  return { files, commits, read, commit, run }
}

await test('单次允许和拒绝均不复用，整轮授权仅适用于本轮同一文件', async () => {
  const { files, run } = memory()
  const requests: EditReview[] = []
  const decisions = ['once', 'deny', 'turn', 'deny', 'deny'] as const
  const review: ReviewEdit = request => {
    const decision = decisions[requests.length] ?? 'deny'
    requests.push(request)
    return Promise.resolve({ requestId: request.requestId, decision })
  }
  const first = await run(['/a', '/a', '/a', '/a', '/b'], review)
  assert.deepEqual(first.tools.map(t => t.status), ['success', 'denied', 'success', 'success', 'denied'])
  const next = await run(['/a'], review)
  assert.equal(next.tools[0]?.status, 'denied')
  assert.deepEqual([...files], [['/a', '甲甲甲']])
  assert.deepEqual(requests.map(r => [r.turnId, r.callId, r.target, r.before, r.after]), [
    [turnId, '0', '/a', null, '甲'],
    [turnId, '1', '/a', '甲', '甲甲'],
    [turnId, '2', '/a', '甲', '甲甲'],
    [turnId, '4', '/b', null, '甲'],
    [turnId, '0', '/a', '甲甲甲', '甲甲甲甲'],
  ])
  assert.equal(new Set(requests.map(r => r.requestId)).size, requests.length)
})

await test('缺少审批器、旧审批响应、重复使用和关闭会话后均拒绝提交', async () => {
  const { read, commit, commits } = memory()
  const missing = createApprovalSession({ turnId })
  assert.equal((await missing.forCall('A').applyEdit(edit, read, commit)).status, 'denied')
  let oldId = ''
  const reviewed: string[] = []
  const reviewEdit: ReviewEdit = request => {
    reviewed.push(request.callId)
    oldId ||= request.requestId
    return Promise.resolve({ requestId: oldId, decision: 'once' })
  }
  const session = createApprovalSession({ turnId, reviewEdit })
  const apply = session.forCall('A').applyEdit
  assert.equal((await apply(edit, read, commit)).status, 'success')
  const other = { ...edit, target: '/b' }
  assert.equal((await apply(other, read, commit)).status, 'denied')
  assert.equal((await session.forCall('B').applyEdit(other, read, commit)).status, 'denied')
  const late = session.forCall('C').applyEdit
  session.close()
  assert.equal((await late(other, read, commit)).status, 'denied')
  assert.deepEqual(reviewed, ['A', 'B'])
  assert.deepEqual(commits, [edit])
})

await test('审批期间新建的空文件与原先不存在的文件不同，不能覆盖', async () => {
  const { files, read, commit, commits } = memory()
  const reviewEdit: ReviewEdit = request => {
    files.set(request.target, '')
    return Promise.resolve({ requestId: request.requestId, decision: 'once' })
  }
  const session = createApprovalSession({ turnId, reviewEdit })
  const result = await session.forCall('A').applyEdit(edit, read, commit)
  assert.equal(result.status, 'error')
  assert.equal(files.get(edit.target), '')
  assert.deepEqual(commits, [])
})

await test('原文与候选内容一致时跳过审批和提交', async () => {
  const { files, read, commit, commits } = memory()
  files.set(edit.target, edit.after)
  const session = createApprovalSession({ turnId, reviewEdit: () => assert.fail('不应请求审批') })
  const result = await session.forCall('A').applyEdit({ ...edit, before: edit.after }, read, commit)
  assert.equal(result.status, 'success')
  assert.deepEqual(commits, [])
})

await test('审批中取消回合，迟到的允许不会触发提交', async () => {
  const { run, commits } = memory()
  const controller = new AbortController()
  const turn = await run(['/a'], request => {
    controller.abort()
    return Promise.resolve({ requestId: request.requestId, decision: 'once' })
  }, controller.signal)
  assert.equal(turn.status, 'cancelled')
  assert.deepEqual(commits, [])
})

await test('保存失败后撤销本轮同文件授权，重试时重新审批', async () => {
  const { read, commit, commits } = memory()
  const reviewed: string[] = []
  const reviewEdit: ReviewEdit = ({ callId, requestId }) => {
    reviewed.push(callId)
    return Promise.resolve({ requestId, decision: callId === 'A' ? 'turn' : 'deny' })
  }
  const session = createApprovalSession({ turnId, reviewEdit })
  assert.equal((await session.forCall('A').applyEdit(edit, read, commit)).status, 'success')
  const next = { ...edit, before: edit.after, after: '更新内容' }
  const failed = await session.forCall('B').applyEdit(next, read, () => { throw new Error('保存失败') })
  assert.equal(failed.status, 'error')
  assert.equal((await session.forCall('C').applyEdit(next, read, commit)).status, 'denied')
  assert.deepEqual(reviewed, ['A', 'C'])
  assert.deepEqual(commits, [edit])
})
