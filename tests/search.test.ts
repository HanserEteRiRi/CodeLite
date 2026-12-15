import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runAgentTurn } from '../src/core/agent.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import { createToolRegistry } from '../src/core/tools.ts'
import { replayTurn, type ToolCall } from '../src/core/turn.ts'
import { createFileTools } from '../src/tools/files.ts'

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'codelite-search-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', '示例.txt'), '开头\r\n甲.乙 甲.乙\r\n甲和乙\r\n--help')
  await writeFile(join(root, 'other.txt'), '开头')
  const { executeTool } = createToolRegistry(await createFileTools(root))
  async function search(input: ToolCall['input'], status = 'success'): Promise<unknown> {
    const result = await executeTool({ id: 'A', name: 'grep_files', input })
    assert.ok('status' in result)
    assert.equal(result.status, status, result.output)
    assert.ok(!result.output.includes(basename(temp)))
    if (status === 'success') return JSON.parse(result.output)
  }
  return { root, temp, search, executeTool }
}

const path = 'src/示例.txt'
const literal = { path, line: 2, text: '甲.乙 甲.乙' }

await test('默认按字面量逐行搜索，显式正则可匹配其他字符，超出上限才截断', async t => {
  const { search } = await fixture(t)
  const pattern = '甲.乙'
  assert.deepEqual(await search({ pattern, limit: 1 }), { matches: [literal], truncated: false })
  assert.deepEqual(await search({ pattern, regex: true, path: 'src' }), {
    matches: [literal, { path, line: 3, text: '甲和乙' }], truncated: false,
  })
  assert.deepEqual(await search({ pattern, regex: true, limit: 1 }), {
    matches: [literal], truncated: true,
  })
})

await test('限制目录和单文件范围，接受短横线开头的文本，无匹配时成功', async t => {
  const { search } = await fixture(t)
  assert.deepEqual(await search({ path: 'src', pattern: '开头' }), {
    matches: [{ path, line: 1, text: '开头' }], truncated: false,
  })
  assert.deepEqual(await search({ path, pattern: '--help' }), {
    matches: [{ path, line: 4, text: '--help' }], truncated: false,
  })
  assert.deepEqual(await search({ path: 'other.txt', pattern: '甲' }), { matches: [], truncated: false })
})

await test('拒绝无效参数和正则，响应预取消', async t => {
  const { search, executeTool } = await fixture(t)
  const pattern = '甲'
  for (const input of [{}, { pattern: ' ' }, { pattern: 1 }, { pattern: '甲\n乙' },
    { pattern: '[', regex: true }, { pattern, regex: 'true' }, { pattern, path: 1 },
    { pattern, limit: 0 }, { pattern, limit: 201 }, { pattern, limit: 1.5 }, { pattern, extra: true }]) {
    await search(input, 'error')
  }
  const call = { id: 'A', name: 'grep_files', input: { pattern } }
  await assert.rejects(executeTool(call, AbortSignal.abort()), { name: 'AbortError' })
})

await test('拒绝越界路径，遍历时跳过链接、隐藏项和 node_modules', async t => {
  const { root, temp, search } = await fixture(t)
  const outside = join(temp, 'outside')
  const pattern = '跳过'
  for (const dir of [outside, join(root, 'node_modules'), join(root, '.hidden')]) {
    await mkdir(dir)
    await writeFile(join(dir, 'note.txt'), pattern)
  }
  await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const target of ['../outside', outside, 'link']) {
    await search({ pattern, path: target }, 'denied')
  }
  assert.deepEqual(await search({ pattern }), { matches: [], truncated: false })
})

await test('Agent 将真实搜索结果交回模拟模型', async t => {
  const { executeTool } = await fixture(t)
  const mock = createMockModel([
    { type: 'tools', calls: [{ id: 'A', name: 'grep_files', input: { pattern: '甲.乙' } }] },
    { type: 'final', text: '找到一行' },
  ])
  let observed = ''
  const events = await runAgentTurn({
    turnId: 't1', userMessage: '搜索甲.乙', executeTool,
    model: {
      respond(messages, signal) {
        const last = messages.at(-1)
        if (last?.type === 'tool.result') observed = last.output
        return mock.respond(messages, signal)
      },
    },
  })
  assert.equal(replayTurn(events).status, 'completed')
  assert.deepEqual(JSON.parse(observed), { matches: [literal], truncated: false })
})

await test('截断长行时保留行尾命中和完整的 Unicode 字符', async t => {
  const { root, search } = await fixture(t)
  const pattern = '末尾命中'
  await writeFile(join(root, 'long.txt'), '首行\n' + '甲🍊'.repeat(1500) + pattern)
  const result = await search({ pattern })
  assert.ok(result && typeof result === 'object' && 'matches' in result)
  assert.ok(Array.isArray(result.matches))
  const match: unknown = result.matches[0]
  assert.ok(match && typeof match === 'object' && 'text' in match && typeof match.text === 'string')
  assert.ok(match.text.includes(pattern))
  assert.ok(match.text.isWellFormed())
  assert.doesNotMatch(match.text, /�/)
  assert.deepEqual(result, { matches: [{ path: 'long.txt', line: 2, text: match.text }], truncated: true })
})

await test('单文件搜索将短横线文件名识别为普通路径', async t => {
  const { root, search } = await fixture(t)
  await writeFile(join(root, '-'), '目标')
  assert.deepEqual(await search({ path: '-', pattern: '目标' }), {
    matches: [{ path: '-', line: 1, text: '目标' }], truncated: false,
  })
})
