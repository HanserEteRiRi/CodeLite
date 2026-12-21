import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const model = 'fixture-openai'
const apiKey = 'private-loopback-key'
const probe = ['config', 'test']
const user = (content: string) => ({ role: 'user', content })
const error = { code: 'server_error', message: 'private-error ' + apiKey }

type Reply = 'ok' | 'truncated' | 'failed' | 'mismatch' | 'tool' | 'incomplete' | 401 | 307

function stream(reply: Exclude<Reply, number>, index: number, text: string) {
  const response = { id: 'resp_' + index, object: 'response', model, status: 'in_progress', output: [] }
  const item = { id: 'msg_' + index, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
  const part = { type: 'output_text', annotations: [], text: '' }
  const position = { item_id: item.id, output_index: 0, content_index: 0 }
  const events: string[] = []
  function emit(type: string, fields: object) {
    const data = JSON.stringify({ type, sequence_number: events.length, ...fields })
    events.push(`event: ${type}\ndata: ${data}\n\n`)
  }
  emit('response.created', { response })
  emit('response.output_item.added', { output_index: 0, item })
  emit('response.content_part.added', { ...position, part })
  for (const delta of [text.slice(0, 2), text.slice(2)]) emit('response.output_text.delta', { ...position, delta })
  if (reply === 'failed') emit('response.failed', { response: { ...response, status: 'failed', error } })
  if (reply === 'incomplete') emit('response.incomplete', {
    response: { ...response, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
  })
  if (reply === 'ok' || reply === 'mismatch' || reply === 'tool') {
    if (reply === 'mismatch') text += 'changed'
    const done = { ...item, status: 'completed', content: [{ ...part, text }] }
    emit('response.output_text.done', { ...position, text })
    emit('response.content_part.done', { ...position, part: done.content[0] })
    emit('response.output_item.done', { output_index: 0, item: done })
    const usage = { input_tokens: 4, output_tokens: 3, total_tokens: 7 }
    const output = reply === 'tool' ? [done, { type: 'function_call', name: 'run_command' }] : [done]
    emit('response.completed', { response: { ...response, status: 'completed', output, usage } })
  }
  return events.join('')
}

async function run(t: TestContext, args: string[], input: string, replies: Reply[], status = 0) {
  const home = await mkdtemp(join(tmpdir(), 'codelite-openai-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'project')
  await mkdir(cwd)
  const testing = args[0] === 'config'
  const bodies: Record<string, unknown>[] = []
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      bodies.push(JSON.parse(body) as Record<string, unknown>)
      const reply = replies[bodies.length - 1]
      requests.push({
        method: req.method, path: req.url,
        authenticated: req.headers.authorization === 'Bearer ' + apiKey && req.headers['x-api-key'] === undefined &&
          !JSON.stringify(req.headers).includes('decoy-'),
      })
      if (!reply) return res.writeHead(400).end()
      if (reply === 307) return res.writeHead(307, { Location: '/redirect' }).end()
      if (reply === 401) return res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error }))
      const text = testing ? 'private-reply' : '模拟答复' + bodies.length
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(stream(reply, bodies.length, text))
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
  const origin = `http://127.0.0.1:${address.port}`
  async function invoke(args: string[], input: string) {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd, timeout: 15000, windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
        CODELITE_PROVIDER: 'openai', OPENAI_API_KEY: apiKey, OPENAI_MODEL: model, OPENAI_BASE_URL: origin + '/private/v1',
        OPENAI_LOG: 'debug', OPENAI_ORG_ID: 'decoy-org', OPENAI_PROJECT_ID: 'decoy-project', OPENAI_ADMIN_KEY: 'decoy-admin',
        ANTHROPIC_API_KEY: 'decoy-key', ANTHROPIC_MODEL: 'decoy-model', ANTHROPIC_BASE_URL: origin + '/decoy-base',
      },
    })
    let output = ''
    let prompt = ''
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk
        if (testing && !prompt && output.includes('[y/N]')) {
          prompt = output
          child.stdin.end(input)
        }
      })
    }
    if (!testing) child.stdin.end(input)
    const [code] = await once(child, 'close') as [number | null]
    assert.doesNotMatch(output, /private-|decoy-|\/private\/v1/)
    assert.equal(code, status, output)
    assert.match(testing ? prompt : output, /OpenAI Responses/)
    if (testing) assert.ok(prompt.includes(origin) && prompt.includes(model) && prompt.includes('计费'), prompt)
    return output
  }
  let output = await invoke(args, input)
  if (args.includes('--save')) {
    const id = /会话 ID\s+([0-9a-f-]+)/.exec(output)?.[1]
    assert.ok(id)
    const sessions = join(home, '.code-lite', 'sessions')
    const [workspace] = await readdir(sessions)
    assert.ok(workspace)
    const log = await readFile(join(sessions, workspace, id + '.jsonl'), 'utf8')
    assert.doesNotMatch(log, /private-|decoy-|\/private\/v1|resp_1/)
    output += await invoke(['chat', '--resume', id], '继续\n/exit\n')
  }
  assert.deepEqual(requests, replies.map(() => ({ method: 'POST', path: '/private/v1/responses', authenticated: true })))
  for (const body of bodies) {
    assert.doesNotMatch(JSON.stringify(body), /decoy-|private-loopback-key/)
    const { input, instructions, ...options } = body
    assert.deepEqual(options, { model, stream: true, store: false, max_output_tokens: testing ? 64 : 8192 })
    if (testing) {
      assert.equal(instructions, undefined)
      const message = 'Reply with OK.'
      assert.deepEqual(input, typeof input === 'string' ? message : [user(message)])
    } else {
      assert.ok(typeof instructions === 'string' && instructions.trim())
    }
  }
  return { output, inputs: bodies.map(body => body.input) }
}

await test('OpenAI config test 确认后只发送一次固定短消息，展示用量并隐藏回复', async t => {
  const { output } = await run(t, probe, 'y\n', ['ok'])
  assert.match(output, /连接成功/)
  assert.match(output, /输入 4 · 输出 3 Token/)
})

await test('OpenAI config test 默认取消，不发送请求', async t => {
  const { output } = await run(t, probe, '\n', [])
  assert.match(output, /已取消/)
})

for (const reply of [401, 307, 'truncated', 'failed', 'incomplete', 'tool', 'mismatch'] as const) {
  await test(`OpenAI config test 遇到 ${reply} 不泄露响应或重试`, async t => {
    const { output } = await run(t, probe, 'y\n', [reply], 1)
    assert.match(output, /连接检测失败/)
    assert.doesNotMatch(output, /连接成功/)
    if (reply === 401) assert.match(output, /401/)
    if (reply === 307) assert.match(output, /重定向/)
    if (reply === 'incomplete') assert.match(output, /输出上限/)
  })
}

await test('OpenAI ask 分开发送指令与问题，增量文本只显示一次', async t => {
  const { output, inputs } = await run(t, ['ask', '你好'], '', ['ok'])
  assert.deepEqual(inputs, [[user('你好')]])
  assert.equal(output.split('模拟答复1').length, 2)
})

await test('OpenAI chat 保留完整回合，丢弃失败回合，/clear 后从空历史开始', async t => {
  const input = '第一问\n失败问\n第二问\n/clear\n新问题\n/exit\n'
  const { output, inputs } = await run(t, ['chat'], input, ['ok', 'failed', 'ok', 'ok'])
  const history = [user('第一问'), { role: 'assistant', content: '模拟答复1' }]
  assert.deepEqual(inputs, [
    [user('第一问')], [...history, user('失败问')], [...history, user('第二问')], [user('新问题')],
  ])
  assert.match(output, /模拟答复4/)
})

await test('OpenAI 另开进程恢复已保存的纯文本会话，不保存连接信息或服务端 ID', async t => {
  const { output, inputs } = await run(t, ['chat', '--save'], '开头\n/exit\n', ['ok', 'ok'])
  assert.match(output, /已恢复 2 条消息/)
  assert.deepEqual(inputs[1], [user('开头'), { role: 'assistant', content: '模拟答复1' }, user('继续')])
})

await test('OpenAI 暂不启用工具，在读取技能或连接 MCP 之前停止', async t => {
  for (const flags of [['--skills'], ['--mcp', 'fixture'], ['--project-mcp', 'fixture']]) {
    const { output } = await run(t, ['chat', ...flags], '/exit\n', [], 1)
    assert.match(output, /仅支持文本对话/)
  }
})
