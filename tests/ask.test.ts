import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

function message(withTool: boolean, truncated: boolean) {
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
    id: withTool ? 'msg_1' : 'msg_2', type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 },
  } })
  const parts = withTool ? ['准备', '读取'] : ['最终', '答复']
  block(0, { type: 'text', text: '' }, parts.map(text => ({ type: 'text_delta', text })))
  if (withTool) {
    block(1, { type: 'tool_use', id: toolId, name: 'read_file', input: {} },
      ['{"path":"no', 'te.txt"}'].map(partial_json => ({ type: 'input_json_delta', partial_json })))
  }
  emit('message_delta', {
    delta: { stop_reason: withTool ? 'tool_use' : 'end_turn', stop_sequence: null },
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

async function ask(t: TestContext, input: string, mode: Mode = 'normal') {
  const cwd = await mkdtemp(join(tmpdir(), 'codelite-ask-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, 'note.txt'), marker)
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
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(message(bodies.length === 1, mode === 'truncated'))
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
  const child = spawn(process.execPath, [entry, 'ask', '读取笔记'], {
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
  return { code, output, requests: bodies.map(body => JSON.parse(body) as RequestBody) }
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
