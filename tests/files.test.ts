import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runAgentTurn } from '../src/core/agent.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import { createToolRegistry } from '../src/core/tools.ts'
import { replayTurn, type ToolCall } from '../src/core/turn.ts'
import { createFileTools } from '../src/tools/files.ts'

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'codelite-files-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  await mkdir(root)
  const { executeTool } = createToolRegistry(await createFileTools(root))
  async function call(name: string, input: ToolCall['input'] = {}, status = 'success') {
    const result = await executeTool({ id: 'test', name, input })
    assert.ok('status' in result)
    assert.equal(result.status, status, result.output)
    assert.ok(!result.output.includes(temp))
    return result.output
  }
  return { root, temp, executeTool, call }
}

await test('单层目录按名称分页，区分文件、目录和空目录', async t => {
  const { root, call } = await fixture(t)
  await mkdir(join(root, 'empty'))
  const names = Array.from({ length: 200 }, (_, i) => String(i).padStart(3, '0'))
  await Promise.all(names.map(name => writeFile(join(root, name), '')))
  assert.deepEqual(JSON.parse(await call('list_files')), {
    path: '.', offset: 0, entries: names.map(name => ({ name, type: 'file' })),
    total: 201, truncated: true, nextOffset: 200,
  })
  assert.deepEqual(JSON.parse(await call('list_files', { offset: 200 })), {
    path: '.', offset: 200, entries: [{ name: 'empty', type: 'directory' }],
    total: 201, truncated: false, nextOffset: null,
  })
  assert.deepEqual(JSON.parse(await call('list_files', { path: 'empty' })), {
    path: 'empty', offset: 0, entries: [], total: 0, truncated: false, nextOffset: null,
  })
})

await test('按 Unicode 码点分页，跨块的 emoji 保持完整，末尾无需再请求', async t => {
  const { root, call } = await fixture(t)
  const path = '文本.txt'
  // 让 emoji 的第一个字节落在首个 16 KiB 缓冲区的末位。
  const prefix = '甲乙甲' + 'a'.repeat(16 * 1024 - 1 - Buffer.byteLength('甲乙甲'))
  await writeFile(join(root, path), prefix + '😀尾')
  async function check(offset: number, limit: number, content: string, nextOffset: number | null) {
    assert.deepEqual(JSON.parse(await call('read_file', { path, offset, limit })), {
      path, offset, content, nextOffset, truncated: nextOffset !== null,
    })
  }
  await check(1, 1, '乙', 2)
  await check(prefix.length, 1, '😀', prefix.length + 1)
  await check(prefix.length + 1, 1, '尾', null)
  await check(20000, 10, '', null)
})

await test('拒绝非法参数、错误类型、缺失文件及非 UTF-8 文本', async t => {
  const { root, call } = await fixture(t)
  const path = 'demo'
  await writeFile(join(root, path), 'ok')
  for (const input of [{}, { path: ' ' }, { path, offset: -1 }, { path, offset: 0.5 },
    { path, limit: 0 }, { path, limit: 20001 }, { path, extra: 1 }, { path: '.' }, { path: 'missing' }]) {
    await call('read_file', input, 'error')
  }
  await call('list_files', { path }, 'error')
  await call('list_files', { limit: 201 }, 'error')
  for (const bytes of [Buffer.from('a\0b'), Buffer.of(0xf0, 0x9f)]) {
    await writeFile(join(root, path), bytes)
    await call('read_file', { path }, 'error')
  }
})

await test('拒绝越界路径及指向外部同名前缀目录的链接', async t => {
  const { root, temp, call } = await fixture(t)
  const other = join(temp, 'project-other')
  await mkdir(other)
  await writeFile(join(other, 'outside'), '外部内容')
  await symlink(other, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const path of [join(other, 'outside'), '../project-other/outside', 'link/outside',
    'p\0ath', 'C:relative', 'file:stream', 'NUL.txt']) {
    await call('read_file', { path }, 'denied')
  }
  await call('list_files', { path: 'link' }, 'denied')
  assert.deepEqual(JSON.parse(await call('list_files')), {
    path: '.', offset: 0, entries: [{ name: 'link', type: 'link' }],
    total: 1, truncated: false, nextOffset: null,
  })
})

await test('Agent 读取临时项目文件，将实际读取结果交回模型', async t => {
  const { root, executeTool } = await fixture(t)
  await writeFile(join(root, 'README.md'), '项目说明')
  const mock = createMockModel([
    { type: 'tools', calls: [{ id: 'A', name: 'read_file', input: { path: 'README.md' } }] },
    { type: 'final', text: '已读' },
  ])
  let observed = ''
  const events = await runAgentTurn({
    turnId: 't1', userMessage: '读说明', executeTool,
    model: {
      respond(messages, signal) {
        const last = messages.at(-1)
        if (last?.type === 'tool.result') observed = last.output
        return mock.respond(messages, signal)
      },
    },
  })
  assert.equal(replayTurn(events).status, 'completed')
  assert.match(observed, /项目说明/)
})
