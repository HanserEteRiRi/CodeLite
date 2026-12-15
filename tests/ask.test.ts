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
  citation?: object
  calls?: { id: string, name: string, input: Record<string, string> }[]
  truncated?: boolean
}

function read(path: string): Reply {
  return { text: '准备读取', calls: [{ id: toolId, name: 'read_file', input: { path } }] }
}

function message({ text, calls = [], truncated, citation }: Reply, index: number) {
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
    usage: { output_tokens: 5 },
  })
  if (!truncated) emit('message_stop')
  return events.join('')
}

interface RequestBody {
  model: string
  stream: boolean
  tools: { name: string, input_schema: { type: string } }[]
  messages: { role: string, content: string | { type: string, tool_use_id?: string, content?: unknown }[] }[]
}

type Mode = 'normal' | 'unauthorized' | 'missing' | 'truncated'

async function ask(t: TestContext, input: string, mode: Mode = 'normal', chat?: Reply[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'codelite-ask-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, 'note.txt'), marker)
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
      const reply = script[bodies.length - 1]
      if (!reply) return res.writeHead(400).end()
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
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      ANTHROPIC_API_KEY: mode === 'missing' ? '' : apiKey,
      ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: mode === 'missing' ? '' : model,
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
    assert.equal(first.tools.length, 8)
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

async function chat(t: TestContext, input: string, script: Reply[]) {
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
