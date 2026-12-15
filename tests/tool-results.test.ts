import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { budgetResults, createResultProjection } from '../src/core/result-budget.ts'
import { createToolRegistry } from '../src/core/tools.ts'
import type { ToolCall } from '../src/core/turn.ts'
import { createResultStore } from '../src/tools/tool-results.ts'

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'codelite-result-test-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const store = createResultStore(base)
  const { executeTool } = createToolRegistry([store.tool])
  async function read(input: ToolCall['input'], status = 'success'): Promise<unknown> {
    const result = await executeTool({ id: 'A', name: 'read_tool_result', input })
    assert.ok('status' in result)
    assert.equal(result.status, status, result.output)
    if (status === 'success') return JSON.parse(result.output)
  }
  return { base, store, read }
}

await test('按需创建会话目录，默认按 2000 个码点分页，emoji 不拆分', async t => {
  const { base, store, read } = await fixture(t)
  assert.deepEqual(await readdir(base), [])
  const first = '甲'.repeat(1999) + '🍊'
  const ref = await store.save(first + '乙😀')
  assert.deepEqual(await read({ ref }), { content: first, nextOffset: 2000 })
  assert.deepEqual(await read({ ref, offset: 2000, limit: 1 }), { content: '乙', nextOffset: 2001 })
  assert.deepEqual(await read({ ref, offset: 2001 }), { content: '😀', nextOffset: null })
})

await test('拒绝非法参数、路径、跨会话引用和同长度篡改', async t => {
  const { base, store, read } = await fixture(t)
  const ref = await store.save('甲乙')
  const [dir] = await readdir(base)
  assert.ok(dir)
  const file = join(base, dir, ref + '.txt')
  for (const input of [
    {}, { ref: '未知' }, { ref: file }, { ref: '../' + ref }, { ref, extra: true },
    { ref, offset: -1 }, { ref, offset: 0.5 }, { ref, limit: 0 }, { ref, limit: 2001 },
  ]) await read(input, 'error')
  const other = createResultStore(base)
  const foreign = await other.save('甲乙')
  assert.notEqual(foreign, ref)
  await read({ ref: foreign }, 'error')
  await writeFile(file, '乙甲')
  await read({ ref }, 'error')
})

await test('discard 只删除指定结果，clear 清空目录和旧引用后仍能保存', async t => {
  const { base, store, read } = await fixture(t)
  const a = await store.save('甲')
  const b = await store.save('乙')
  await store.discard([a])
  await read({ ref: a }, 'error')
  assert.deepEqual(await read({ ref: b }), { content: '乙', nextOffset: null })
  const [dir] = await readdir(base)
  assert.ok(dir)
  assert.deepEqual(await readdir(join(base, dir)), [b + '.txt'])
  await store.clear()
  assert.deepEqual(await readdir(base), [])
  const ref = await store.save('丙')
  await read({ ref: b }, 'error')
  assert.deepEqual(await read({ ref }), { content: '丙', nextOffset: null })
})

function checkPreview(output: string | undefined, original: string, ref: string | null) {
  assert.ok(output && Buffer.byteLength(output) <= 24000)
  const data = JSON.parse(output) as { ref: string | null, preview: string, nextOffset: number | null }
  assert.equal(data.ref, ref)
  assert.ok(original.startsWith(data.preview) && data.preview.isWellFormed())
  const length = [...data.preview].length
  assert.ok(length > 0 && length <= 2000)
  assert.equal(data.nextOffset, ref === null ? null : length)
}

await test('单项恰好 24000 字节不裁剪，超出时只保存超限原文并按码点预览', async () => {
  const exact = '🍊'.repeat(6000)
  const over = exact + 'a'
  const saved: string[] = []
  const outputs = await budgetResults([exact, over], text => {
    saved.push(text)
    return Promise.resolve('ref1')
  })
  assert.deepEqual(saved, [over])
  assert.equal(outputs[0], exact)
  checkPreview(outputs[1], over, 'ref1')
})

await test('批次超限时优先替换最大项，预览封装及转义字符计入 60000 字节', async () => {
  const largest = '\0'.repeat(23000)
  const inputs = ['a'.repeat(18000), largest, 'b'.repeat(20000), '尾']
  const saved: string[] = []
  const outputs = await budgetResults(inputs, text => {
    saved.push(text)
    return Promise.resolve('ref2')
  })
  assert.deepEqual(saved, [largest])
  assert.equal(outputs[0], inputs[0])
  assert.deepEqual(outputs.slice(2), inputs.slice(2))
  checkPreview(outputs[1], largest, 'ref2')
  assert.ok(outputs.reduce((total, value) => total + Buffer.byteLength(value), 0) <= 60000)
})

await test('多项转义后超出整批预算时继续缩减，保留每项对应的引用', async () => {
  const inputs = Array.from({ length: 6 }, (_, i) => String.fromCharCode(i).repeat(24000))
  const saved = new Map<string, string>()
  const outputs = await budgetResults(inputs, text => {
    const ref = 'ref-' + saved.size
    saved.set(text, ref)
    return Promise.resolve(ref)
  })
  assert.equal(outputs.length, inputs.length)
  assert.ok(outputs.reduce((total, value) => total + Buffer.byteLength(value), 0) <= 60000)
  inputs.forEach((original, i) => {
    const ref = saved.get(original)
    if (ref) checkPreview(outputs[i], original, ref)
    else assert.equal(outputs[i], original)
  })
})

await test('存储目录不可用时保存失败，预算处理仍返回受限预览并标明失败', async t => {
  const { base } = await fixture(t)
  const blocked = join(base, '普通文件')
  await writeFile(blocked, '')
  const store = createResultStore(blocked)
  const original = '甲'.repeat(9000)
  await assert.rejects(store.save(original))
  const [output] = await budgetResults([original], text => store.save(text))
  checkPreview(output, original, null)
  assert.match(output ?? '', /失败|错误|error/)
})

await test('重复投影复用引用，不改变原始事件、失败状态或前后批次的内容', async () => {
  const saved: string[] = []
  const project = createResultProjection(text => {
    saved.push(text)
    return Promise.resolve('first')
  })
  const error = { type: 'tool.result', callId: 'A', status: 'error', output: '错'.repeat(9000) } as const
  const second = { type: 'tool.result', callId: 'B', status: 'success', output: '乙'.repeat(8000) } as const
  const first = await project([error])
  const later = await project([error, { type: 'tool.requested', call: { id: 'B', name: 'read_file', input: {} } }, second])
  assert.deepEqual(saved, ['错'.repeat(9000)])
  assert.equal(error.output, saved[0])
  assert.deepEqual(later[0], first[0])
  assert.partialDeepStrictEqual(first[0], { callId: 'A', status: 'error' })
  checkPreview(first[0]?.output, error.output, 'first')
  assert.deepEqual(later[2], second)
})
