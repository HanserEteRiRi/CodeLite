import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const apiKey = 'fake-key-for-loopback-only'
const model = 'fixture-model'
const marker = '仅在临时文件里的内容'
const toolId = 'toolu_fixture'

interface Reply {
  text: string
  usage?: { input_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number }
  citation?: object
  calls?: { id: string, name: string, input: Record<string, string | number> }[]
  truncated?: boolean
}

function read(path: string): Reply {
  return { text: '准备读取', calls: [{ id: toolId, name: 'read_file', input: { path } }] }
}

function message({ text, calls = [], truncated, citation, usage }: Reply, index: number) {
  const events: string[] = []
  function emit(type: string, data: object = {}) {
    events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  }
  function block(index: number, content_block: object, deltas: object[]) {
    emit('content_block_start', { index, content_block })
    for (const delta of deltas) emit('content_block_delta', { index, delta })
    emit('content_block_stop', { index })
  }
  emit('message_start', { message: {
    id: 'msg_' + index, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 },
  } })
  const parts = [text.slice(0, 2), text.slice(2)]
  const deltas: object[] = parts.map(text => ({ type: 'text_delta', text }))
  if (citation) deltas.push({ type: 'citations_delta', citation })
  block(0, { type: 'text', text: '' }, deltas)
  for (const [i, { id, name, input }] of calls.entries()) {
    const json = JSON.stringify(input)
    block(i + 1, { type: 'tool_use', id, name, input: {} },
      [json.slice(0, 10), json.slice(10)].map(partial_json => ({ type: 'input_json_delta', partial_json })))
  }
  emit('message_delta', {
    delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { ...usage, output_tokens: 5 },
  })
  if (!truncated) emit('message_stop')
  return events.join('')
}

interface RequestBody {
  system: string
  model: string
  max_tokens: number
  stream: boolean
  tools: { name: string, input_schema: { type: string } }[]
  messages: { role: string, content: string | { type: string, tool_use_id?: string, content?: unknown }[] }[]
}

type Mode = 'normal' | 'unauthorized' | 'missing' | 'truncated'
type Step = Reply | ((request: RequestBody) => Reply)

async function ask(t: TestContext, input: string, mode: Mode = 'normal', chat?: Step[], window?: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'codelite-ask-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const temp = await mkdtemp(join(tmpdir(), 'codelite-ask-temp-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  await writeFile(join(cwd, 'note.txt'), marker)
  await writeFile(join(cwd, 'large.txt'), '📚'.repeat(7000) + '仅在最后一页')
  await writeFile(join(cwd, 'other.txt'), '未授权的第二份内容')
  const script = chat ?? [{ ...read('note.txt'), truncated: mode === 'truncated' }, { text: '最终答复' }]
  const bodies: string[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') return res.writeHead(404).end()
    let body = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      bodies.push(body)
      if (mode === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: '恶意回显 ' + apiKey } }))
        return
      }
      const step = script[bodies.length - 1]
      if (!step) return res.writeHead(400).end()
      const reply = typeof step === 'function' ? step(JSON.parse(body) as RequestBody) : step
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(message(reply, bodies.length))
    })
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const args = chat ? ['chat'] : ['ask', '读取笔记']
  const child = spawn(process.execPath, [entry, ...args], {
    cwd, timeout: 15000, windowsHide: true,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: temp, TMP: temp, TMPDIR: temp,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      ANTHROPIC_API_KEY: mode === 'missing' ? '' : apiKey,
      ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: mode === 'missing' ? '' : model,
      CODELITE_CONTEXT_WINDOW: window,
    },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
  }
  child.stdin.end(input)
  const [code] = await once(child, 'close') as [number | null]
  assert.notEqual(code, null, output)
  assert.ok(!output.includes(apiKey))
  assert.deepEqual((await readdir(temp)).filter(name => name.startsWith('codelite-results-')), [])
  return { code, output, requests: bodies.map(body => JSON.parse(body) as RequestBody), cwd }
}

for (const approved of [true, false]) {
  await test(`ask 流式解析工具参数，${approved ? '批准后回传文件内容' : '拒绝后不发送文件内容'}`, async t => {
    const { code, output, requests } = await ask(t, approved ? 'y\n' : 'n\n')
    assert.equal(code, 0, output)
    assert.equal(requests.length, 2)
    const [first, second] = requests
    assert.ok(first && second)
    assert.equal(first.model, model)
    assert.equal(first.stream, true)
    assert.equal(first.tools.length, 9)
    assert.ok(first.tools.some(tool => tool.name === 'read_tool_result'))
    assert.ok(first.tools.every(tool => tool.input_schema.type === 'object'))
    assert.ok(first.tools.some(tool => tool.name === 'read_file'))
    const content = second.messages.at(-1)?.content
    assert.ok(Array.isArray(content))
    const result = content.find(block => block.type === 'tool_result')
    assert.equal(result?.tool_use_id, toolId)
    if (!approved) assert.partialDeepStrictEqual(result, { is_error: true })
    assert.equal(JSON.stringify(result.content).includes(marker), approved)
    assert.equal(JSON.stringify(requests).includes(marker), approved)
    assert.equal(output.split('最终答复').length, 2, output)
  })
}

await test('ask 工具参数完整但缺少 message_stop 时不执行工具或继续请求', async t => {
  const { code, output, requests } = await ask(t, 'y\n', 'truncated')
  assert.notEqual(code, 0)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(output, /read_file|允许读取/)
  assert.ok(!output.includes(marker))
})

await test('ask 认证失败不回显服务端错误或密钥', async t => {
  const { code, output, requests } = await ask(t, '', 'unauthorized')
  assert.notEqual(code, 0)
  assert.equal(requests.length, 1)
  assert.match(output, /401/)
  assert.doesNotMatch(output, /恶意回显/)
})

await test('ask 缺少配置时给出提示，不发起请求', async t => {
  const { code, output, requests } = await ask(t, '', 'missing')
  assert.notEqual(code, 0)
  assert.match(output, /ANTHROPIC_|配置/)
  assert.equal(requests.length, 0)
})

async function chat(t: TestContext, input: string, script: Step[]) {
  const result = await ask(t, input, 'normal', script)
  assert.equal(result.code, 0, result.output)
  assert.equal(result.requests.length, script.length, result.output)
  return result
}

await test('chat 只保留完整回合，失败后可继续，/clear 后从空历史开始', async t => {
  const citation = {
    type: 'char_location', cited_text: '甲', document_index: 0, document_title: '笔记',
    start_char_index: 0, end_char_index: 1,
  }
  const { output, requests } = await chat(t, '第一问\n失败问\n第二问\n/clear\n新问题\n/exit\n', [
    { text: '第一答复', citation }, { text: '丢弃片段', truncated: true }, { text: '第二答复' }, { text: '重置答复' },
  ])
  assert.deepEqual(requests[2]?.messages, [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: [{ type: 'text', text: '第一答复', citations: [citation] }] },
    { role: 'user', content: '第二问' },
  ])
  assert.deepEqual(requests[3]?.messages, [{ role: 'user', content: '新问题' }])
  for (const text of ['第一答复', '第二答复', '重置答复']) assert.equal(output.split(text).length, 2)
})

await test('chat 空行、内置命令、未知命令及 EOF 不请求模型，缺配置退出码为 1', async t => {
  await chat(t, '\n  \n/help\n/未知\n/exit\n忽略此行\n', [])
  await chat(t, '', [])
  const missing = await ask(t, '', 'missing', [])
  assert.equal(missing.code, 1)
  assert.equal(missing.requests.length, 0)
})

await test('chat 追问时取消同批写入，下一轮按顺序发送整批结果、问题和真人回答', async t => {
  const question = '你选哪个？'
  const { requests, cwd } = await chat(t, '帮我选择\n我选择甲\n', [
    { text: '需要确认', calls: [
      { id: 'ask', name: 'ask_user', input: { question } },
      { id: 'write', name: 'write_file', input: { path: 'unexpected.txt', content: '不应写入' } },
    ] },
    { text: '收到回答' },
  ])
  const history = requests[1]?.messages
  assert.ok(history)
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user'])
  assert.partialDeepStrictEqual(history[2]?.content, [
    { type: 'tool_result', tool_use_id: 'ask', content: question },
    { type: 'tool_result', tool_use_id: 'write', is_error: true },
  ])
  assert.equal(history[3]?.content, question)
  assert.equal(history[4]?.content, '我选择甲')
  assert.ok(!(await readdir(cwd)).includes('unexpected.txt'))
})

await test('chat 跨轮重复工具 ID 保留各自参数和结果，第二轮仍需审批', async t => {
  const { requests } = await chat(t, '读笔记\ny\n读另一份\nn\n', [
    read('note.txt'), { text: '笔记已读' }, read('other.txt'), { text: '拒绝读取' },
  ])
  const history = requests[3]?.messages
  assert.ok(history)
  for (const [i, path] of [[1, 'note.txt'], [5, 'other.txt']] as const) {
    const blocks = history[i]?.content
    assert.ok(Array.isArray(blocks))
    assert.partialDeepStrictEqual(blocks.find(b => b.type === 'tool_use'), { id: toolId, input: { path } })
  }
  assert.ok(JSON.stringify(history[2]?.content).includes(marker))
  assert.partialDeepStrictEqual(history[6]?.content, [{ type: 'tool_result', tool_use_id: toolId, is_error: true }])
  assert.ok(!JSON.stringify(requests).includes('未授权的第二份内容'))
})

await test('ask 拒绝非法窗口，预算不足时首个请求也不发送', async t => {
  for (const window of ['8192', '1e5', '9007199254740992', '8193']) {
    const { code, requests, output } = await ask(t, '', 'normal', undefined, window)
    assert.equal(code, 1, output)
    assert.equal(requests.length, 0)
    assert.match(output, window === '8193' ? /上下文预算/ : /CODELITE_CONTEXT_WINDOW/)
  }
})

await test('chat /context 不联网，按流末用量合计输入与两种缓存，清空后恢复本地估算', async t => {
  const usage = { input_tokens: 15, cache_read_input_tokens: 20, cache_creation_input_tokens: 25 }
  const { output, requests } = await chat(t, '/context\n第一问\n/context\n/clear\n/context\n新问题\n', [
    { text: '第一答复', usage }, { text: '重置答复' },
  ])
  assert.match(output, /本地估算.*按服务用量校准.*输入约 65 \/ 119808.*本地估算/s)
  assert.match(output, /输入\s*60\D+输出\s*5/)
  assert.equal(requests[0]?.max_tokens, 8192)
  assert.deepEqual(requests[0]?.messages, [{ role: 'user', content: '第一问' }])
  assert.deepEqual(requests[1]?.messages, [{ role: 'user', content: '新问题' }])
})

await test('chat 新增工具结果超预算时拦截后续请求，失败回合不污染历史和用量', async t => {
  // 默认窗口扣除预留输出后可用 119808，当前输入和输出共用掉 119803。
  const usage = { input_tokens: 119748, cache_read_input_tokens: 20, cache_creation_input_tokens: 30 }
  const { requests, output } = await chat(t, '读取文件\ny\n继续提问\n', [
    { ...read('note.txt'), usage }, { text: '继续答复' },
  ])
  assert.match(output, /上下文预算不足/)
  assert.ok(output.includes(marker))
  assert.deepEqual(requests[1]?.messages, [{ role: 'user', content: '继续提问' }])
  assert.match(output, /继续答复/)
})

await test('chat 输入恰好用满预算时提醒并允许发送，再多一个 Token 就拦截', async t => {
  const followUp = [{ role: 'user', content: '甲' }]
  const extra = Math.ceil(Buffer.byteLength(JSON.stringify(followUp)) / 3)
  const usage = { input_tokens: 119808 - 5 - extra, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const { requests, output } = await chat(t, '第一问\n甲\n甲乙\n', [
    { text: '第一答复', usage }, { text: '第二答复', usage },
  ])
  assert.deepEqual(requests[1]?.messages.at(-1), followUp[0])
  assert.match(output, /输入约 119808 \/ 119808.*剩余 0/)
  assert.match(output, /85%/)
  assert.match(output, /上下文预算不足.*119809/)
})

function previewRef(request: RequestBody) {
  const results = request.messages[2]?.content
  const content = Array.isArray(results) && results[0]?.content
  if (typeof content !== 'string') return ''
  return (JSON.parse(content) as { ref?: string }).ref ?? ''
}

await test('chat 大结果跨轮保留同一预览，拒绝分页不泄露正文，批准后可读，清空后引用失效', async t => {
  let ref = ''
  const page = (): Reply => ({
    text: '请求末页',
    calls: [{ id: 'page', name: 'read_tool_result', input: { ref, offset: 7000 } }],
  })
  const input = '读取大文件\ny\nn\n继续读取\ny\n/clear\n尝试旧引用\ny\n/exit\n'
  const { requests, output } = await chat(t, input, [
    read('large.txt'),
    request => {
      ref = previewRef(request)
      return page()
    },
    { text: '已拒绝' }, page, { text: '已查看' }, page, { text: '已失效' },
  ])
  assert.ok(ref)
  assert.equal(output.split('完整结果已暂存').length, 2)
  assert.doesNotMatch(JSON.stringify(requests.slice(0, 4)), /仅在最后一页/)
  assert.partialDeepStrictEqual(requests[2]?.messages.at(-1)?.content, [{ tool_use_id: 'page', is_error: true }])
  assert.deepEqual(requests[3]?.messages[2], requests[1]?.messages[2])
  assert.match(JSON.stringify(requests[4]?.messages.at(-1)), /仅在最后一页/)
  assert.partialDeepStrictEqual(requests[6]?.messages.at(-1)?.content, [{ tool_use_id: 'page', is_error: true }])
  assert.doesNotMatch(JSON.stringify(requests.slice(5)), /仅在最后一页/)
})

await test('chat 断流后丢弃本轮引用，结束时清理仍在使用的暂存文件', async t => {
  let ref = ''
  const { requests } = await chat(t, '读取\ny\n再试\ny\n重读\ny\n', [
    read('large.txt'),
    request => {
      ref = previewRef(request)
      return { text: '中断', truncated: true }
    },
    () => ({ text: '请求旧结果', calls: [{ id: 'retry', name: 'read_tool_result', input: { ref } }] }),
    { text: '引用无效' }, read('large.txt'), { text: '完成' },
  ])
  assert.ok(ref)
  assert.partialDeepStrictEqual(requests[3]?.messages.at(-1)?.content, [{ tool_use_id: 'retry', is_error: true }])
  assert.match(JSON.stringify(requests[5]?.messages.at(-1)), /nextOffset/)
})

function usageFor(input: number) {
  return { input_tokens: input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
}

const fiveReads = {
  text: '分段查看',
  calls: [8000, 1000, 1000, 1000, 1000].map((limit, index) => ({
    id: 'read_' + index, name: 'read_file', input: { path: 'large.txt', limit, offset: index * 1000 },
  })),
}
const approvals = '查看文件\ny\ny\ny\ny\ny\n'

await test('chat 在 50% 时轻量压缩，保护首次结果，后续请求沿用缩短后的内容和有效引用', async t => {
  const extra = Math.ceil(Buffer.byteLength(JSON.stringify([{ role: 'user', content: '甲' }])) / 3)
  // 服务返回的 5 个输出 Token 也计入下一次输入。
  const threshold = 119808 / 2 - 5 - extra
  const { requests, output } = await chat(t, approvals + '甲\n乙\ny\n丙\n/clear\n新会话\n', [
    { ...fiveReads, usage: usageFor(60000) },
    { text: '已读取', usage: usageFor(threshold - 1) },
    { text: '仍保留', usage: usageFor(threshold) },
    request => ({
      text: '读取末页', calls: [
        { id: 'page', name: 'read_tool_result', input: { ref: previewRef(request), offset: 7000 } },
      ],
    }),
    { text: '已读取末页' }, { text: '继续对话' }, { text: '重新开始' },
  ])
  const initial = requests[1]?.messages[2]?.content
  const compacted = requests[3]?.messages[2]?.content
  assert.ok(Array.isArray(initial) && Array.isArray(compacted))
  assert.equal(initial.length, 5)
  assert.doesNotMatch(JSON.stringify(initial), /已省略/)
  assert.deepEqual(requests[2]?.messages[2]?.content, initial)
  assert.equal(JSON.stringify(compacted).split('已省略').length, 3)
  assert.deepEqual(compacted.slice(2), initial.slice(2))
  assert.deepEqual(requests[4]?.messages[2]?.content, compacted)
  assert.match(JSON.stringify(requests[4]?.messages.at(-1)), /仅在最后一页/)
  assert.deepEqual(requests[5]?.messages[2]?.content, compacted)
  assert.deepEqual(requests[6]?.messages, [{ role: 'user', content: '新会话' }])
  assert.equal(output.split('轻量压缩').length, 2)
  assert.ok(requests[0]?.tools.every(tool => !Object.hasOwn(tool, 'compactable')))
})

await test('chat 压缩使旧校准失效，断流回滚后仍可重新压缩', async t => {
  const { requests, output } = await chat(t, approvals + '第一次\n/context\n重试\n/context\n', [
    fiveReads, { text: '已读取', usage: usageFor(119803) },
    { text: '未完成', truncated: true }, { text: '恢复成功', usage: usageFor(5000) },
  ])
  assert.match(output, /输入约 119808 \/ 119808.*输入约 5005 \/ 119808/s)
  assert.equal(output.split('轻量压缩').length, 3)
  assert.deepEqual(requests[2]?.messages[2], requests[3]?.messages[2])
  assert.doesNotMatch(JSON.stringify(requests[3]), /第一次|未完成/)
})

await test('chat 轻量压缩后依旧超限时不发送请求，清空后可继续', async t => {
  const input = approvals + '长'.repeat(8000) + '\n/clear\n重新开始\n'
  const { requests, code, output } = await ask(t, input, 'normal', [
    fiveReads, { text: '已读取' }, { text: '已恢复' },
  ], '18000')
  assert.equal(code, 0)
  assert.match(output, /上下文预算不足/)
  assert.equal(requests.length, 3)
  assert.deepEqual(requests[2]?.messages, [{ role: 'user', content: '重新开始' }])
})

await test('chat 提问打断一批工具时，下轮首次发送的结果仍然受保护', async t => {
  const { requests } = await chat(t, approvals + '回答\n追问\n', [
    {
      text: '请确认', usage: usageFor(60000),
      calls: [...fiveReads.calls, { id: 'question', name: 'ask_user', input: { question: '继续吗？' } }],
    },
    { text: '收到', usage: usageFor(60000) }, { text: '总结' },
  ])
  const results = requests[1]?.messages[2]?.content
  assert.ok(Array.isArray(results))
  assert.equal(results.length, 6)
  assert.doesNotMatch(JSON.stringify(results), /已省略/)
  assert.match(JSON.stringify(requests[2]?.messages[2]), /已省略/)
  assert.deepEqual(requests[2]?.messages[3], { role: 'assistant', content: '继续吗？' })
})

await test('同一回合的后续步骤也会压缩，工具调用与最新结果仍然配对', async t => {
  const { requests } = await chat(t, approvals + 'y\n', [
    fiveReads, { ...read('note.txt'), usage: usageFor(60000) }, { text: '完成' },
  ])
  const messages = requests[2]?.messages
  assert.ok(messages)
  assert.deepEqual(messages[1], requests[1]?.messages[1])
  assert.equal(JSON.stringify(messages[2]).split('已省略').length, 4)
  assert.partialDeepStrictEqual(messages[4]?.content, [{ tool_use_id: toolId, type: 'tool_result' }])
  assert.match(JSON.stringify(messages[4]), new RegExp(marker))
})

function longChat(size = 900) {
  const prompts = ['首轮目标', '旧问一', '旧问二', '旧问三', '四', '五', '六', '七', '八', '九']
  const replies: Reply[] = prompts.map((prompt, i) => ({
    text: i >= 1 && i <= 3 ? '答'.repeat(size) : '回复' + prompt,
  }))
  return { input: prompts.join('\n') + '\n', replies }
}

await test('chat 旧用量超限时裁剪完整回合，保护首尾，工具步骤不重复，清空后移除系统提示', async t => {
  const { input, replies } = longChat()
  replies[9]!.usage = usageFor(119803)
  const { requests, output } = await chat(t, input + '当前任务\ny\n追问\n/clear\n重启\n', [
    ...replies, read('note.txt'), { text: '任务完成' }, { text: '已答复' }, { text: '已重启' },
  ])
  const current = requests[10]!
  assert.equal(current.messages.length, 15)
  assert.match(current.system, /早期对话已裁剪/)
  assert.doesNotMatch(JSON.stringify(current.messages), /旧问|已裁剪/)
  assert.equal(current.messages[0]?.content, '首轮目标')
  assert.equal(current.messages[2]?.content, '四')
  assert.equal(current.messages.at(-1)?.content, '当前任务')
  const next = requests[11]!.messages
  assert.equal(next.length, 17)
  assert.deepEqual(next.slice(0, 15), current.messages)
  assert.match(JSON.stringify(next.at(-1)), new RegExp(marker))
  assert.deepEqual(requests[12]!.messages.slice(0, 17), next)
  assert.equal(requests[13]?.system, requests[0]?.system)
  assert.deepEqual(requests[13]?.messages, [{ role: 'user', content: '重启' }])
  assert.equal(output.split('历史裁剪').length, 2)
})

await test('chat 在 70% 边界触发历史裁剪，断流后撤销试算和预算变动', async t => {
  const { input, replies } = longChat()
  const extra = Math.ceil(Buffer.byteLength(JSON.stringify([{ role: 'user', content: '甲' }])) / 3)
  const threshold = Math.ceil(119808 * 0.7) - 5 - extra
  replies[9]!.usage = usageFor(threshold - 1)
  const { requests, output } = await chat(t, input + '甲\n乙\n丙\n', [
    ...replies, { text: '未到阈值', usage: usageFor(threshold) },
    { text: '中断片段', truncated: true }, { text: '重试完成' },
  ])
  assert.match(JSON.stringify(requests[10]?.messages), /旧问一/)
  assert.doesNotMatch(JSON.stringify(requests[11]?.messages), /旧问一/)
  assert.deepEqual(requests[11]?.messages.slice(0, -1), requests[12]?.messages.slice(0, -1))
  assert.equal(requests[12]?.messages.at(-1)?.content, '丙')
  assert.equal(output.split('历史裁剪').length, 3)
})

await test('chat 扣除系统提示成本后节省不足 2000 Token 时保留原文', async t => {
  const { input, replies } = longChat(636)
  replies[9]!.usage = usageFor(90000)
  const { requests, output } = await chat(t, input + '再问\n', [...replies, { text: '收到' }])
  const candidate = requests[10]!.messages.slice(2, 8)
  const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(candidate)) / 3)
  assert.ok(tokens >= 2000 && tokens < 2030)
  assert.equal(candidate[0]?.content, '旧问一')
  assert.equal(requests[10]?.system, requests[0]?.system)
  assert.doesNotMatch(output, /历史裁剪/)
})
