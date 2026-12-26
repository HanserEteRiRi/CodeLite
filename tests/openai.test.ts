import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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

const reasoning = { type: 'reasoning', id: 'rs_private-fixture', summary: [], encrypted_content: 'private-ciphertext' }
const read = (call_id: string, path: string) => ({
  type: 'function_call', call_id, name: 'read_file', arguments: JSON.stringify({ path }),
})
const first = read('call_first', 'note.txt')
const batch = [first, read('call_second', 'hidden.txt'), read('call_third', 'missing.txt')]
const calls = {
  tool: [first], batch, interrupted: [first],
  changed: [first], unknown: [{ ...first, name: 'unknown_tool' }],
  write: [{
    type: 'function_call', call_id: 'call_write', name: 'write_file',
    arguments: JSON.stringify({ path: 'generated.txt', content: 'fixture-created' }),
  }],
  verify: [{
    type: 'function_call', call_id: 'call_verify', name: 'run_command',
    arguments: JSON.stringify({ command: 'node', args: ['-e', "process.stdout.write(require('node:fs').readFileSync('generated.txt'))"] }),
  }],
  malformed: [first, { ...read('call_bad', 'bad.txt'), arguments: '{"path":' }],
  duplicate: [first, read(first.call_id, 'hidden.txt')],
}
type Reply = 'ok' | 'truncated' | 'failed' | 'mismatch' | 'incomplete' | 'summary' | keyof typeof calls | 401 | 307 | 429

function stream(reply: Exclude<Reply, number>, index: number, text: string) {
  const response = { id: 'resp_' + index, object: 'response', model, status: 'in_progress', output: [] }
  const item = { id: 'msg_' + index, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
  const part = { type: 'output_text', annotations: [], text: '' }
  const output: object[] = []
  const events: string[] = []
  function emit(type: string, fields: object) {
    const data = JSON.stringify({ type, sequence_number: events.length, ...fields })
    events.push(`event: ${type}\ndata: ${data}\n\n`)
  }
  emit('response.created', { response })
  if (reply === 'batch') {
    emit('response.output_item.added', { output_index: 0, item: { type: 'reasoning', id: reasoning.id, summary: [] } })
    emit('response.output_item.done', { output_index: 0, item: reasoning })
    output.push(reasoning)
  }
  if (reply === 'summary') text = '<summary>已检查</summary>'
  if (!(reply in calls) || reply === 'batch') {
    const position = { item_id: item.id, output_index: output.length, content_index: 0 }
    emit('response.output_item.added', { output_index: output.length, item })
    emit('response.content_part.added', { ...position, part })
    for (const delta of [text.slice(0, 2), text.slice(2)]) emit('response.output_text.delta', { ...position, delta })
    if (reply === 'failed') emit('response.failed', { response: { ...response, status: 'failed', error } })
    if (reply === 'incomplete') emit('response.incomplete', {
      response: { ...response, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
    })
    if (reply === 'failed' || reply === 'incomplete' || reply === 'truncated') return events.join('')
    if (reply === 'mismatch') text += 'changed'
    const done = { ...item, status: 'completed', content: [{ ...part, text }] }
    emit('response.output_text.done', { ...position, text })
    emit('response.content_part.done', { ...position, part: done.content[0] })
    emit('response.output_item.done', { output_index: output.length, item: done })
    output.push(done)
  }
  for (const call of reply in calls ? calls[reply as keyof typeof calls] : []) {
    const output_index = output.length
    const id = 'fc_' + index + '_' + output_index
    const position = { output_index, item_id: id }
    emit('response.output_item.added', { output_index, item: { ...call, id, status: 'in_progress', arguments: '' } })
    for (const delta of [call.arguments.slice(0, 4), call.arguments.slice(4)]) {
      emit('response.function_call_arguments.delta', { ...position, delta })
    }
    emit('response.function_call_arguments.done', { ...position, name: call.name, arguments: call.arguments })
    const done = { ...call, id, status: 'completed' }
    emit('response.output_item.done', { output_index, item: done })
    output.push(reply === 'changed' ? { ...done, arguments: '{"path":"hidden.txt"}' } : done)
  }
  const usage = { input_tokens: 4, output_tokens: 3, total_tokens: 7 }
  if (reply !== 'interrupted') emit('response.completed', { response: { ...response, status: 'completed', output, usage } })
  return events.join('')
}

async function run(t: TestContext, args: string[], input: string, replies: Reply[], status = 0, retries?: string) {
  const home = await mkdtemp(join(tmpdir(), 'codelite-openai-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'project')
  await mkdir(cwd)
  await writeFile(join(cwd, 'note.txt'), '已批准的正文')
  await writeFile(join(cwd, 'hidden.txt'), 'private-hidden')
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
      if (reply === 429) return res.writeHead(429, { 'Retry-After': '0' }).end(JSON.stringify({ error }))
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
        CODELITE_MAX_RETRIES: retries,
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
  for (const [index, body] of bodies.entries()) {
    assert.doesNotMatch(JSON.stringify(body), /decoy-|private-loopback-key|private-hidden/)
    const { input, instructions, ...options } = body
    const base = { model, stream: true, store: false }
    if (testing) {
      assert.deepEqual(options, { ...base, max_output_tokens: 64 })
      assert.equal(instructions, undefined)
      const message = 'Reply with OK.'
      assert.deepEqual(input, typeof input === 'string' ? message : [user(message)])
    } else {
      assert.ok(typeof instructions === 'string' && instructions.trim())
      if (replies[index] === 'summary') {
        assert.match(instructions, /整理/)
        assert.deepEqual(options, { ...base, max_output_tokens: 2048 })
        continue
      }
      const { tools, ...rest } = options
      assert.deepEqual(rest, { ...base, max_output_tokens: 8192, include: ['reasoning.encrypted_content'] })
      assert.ok(Array.isArray(tools))
      assert.equal(tools.length, 9)
      for (const tool of tools as Record<string, unknown>[]) {
        const { name, description, parameters } = tool
        assert.ok(typeof name === 'string' && typeof description === 'string' && description.trim())
        assert.deepEqual(tool, { type: 'function', name, description, parameters, strict: false })
        assert.partialDeepStrictEqual(parameters, { type: 'object' })
      }
      assert.partialDeepStrictEqual(tools, [{ name: 'read_file', parameters: { required: ['path'] } }])
    }
  }
  return { output, inputs: bodies.map(body => body.input), cwd }
}

await test('OpenAI 限流仅重试当前模型请求，不重复审批、执行或累计用量', async t => {
  const { inputs, output } = await run(t, ['ask', '读文件'], 'y\n', ['tool', 429, 'ok'], 0, '1')
  assert.deepEqual(inputs[1], inputs[2])
  assert.match(output, /HTTP 429.*第 1 次重试/)
  assert.equal(output.split('允许 read_file').length - 1, 1)
  assert.equal(output.split('本次服务用量').length - 1, 2)
})

await test('OpenAI 默认不重试，连接测试和已经开始的流也不重试', async t => {
  await run(t, ['ask', '不重试'], '', [429], 1)
  await run(t, probe, 'y\n', [429], 1, '2')
  await run(t, ['ask', '流中断'], '', ['truncated'], 1, '2')
})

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

const success = {
  type: 'function_call_output', call_id: first.call_id,
  output: JSON.stringify({ path: 'note.txt', offset: 0, content: '已批准的正文', truncated: false, nextOffset: null }),
}

await test('OpenAI ask 接受无文本的工具调用，批准后按 call_id 返回原始结果', async t => {
  const { output, inputs } = await run(t, ['ask', '读文件'], 'y\n', ['tool', 'ok'])
  assert.match(output, /允许 read_file.*已批准的正文.*模拟答复2/s)
  const next = inputs[1] as unknown[]
  assert.equal(next.length, 3)
  assert.partialDeepStrictEqual(next, [user('读文件'), first, success])
})

await test('OpenAI chat 批量调用逐次审批，恢复时保留配对和进度，跳过推理项和执行', async t => {
  const { output, inputs } = await run(t, ['chat', '--save'], '批量读取\ny\nn\ny\n/exit\n', ['batch', 'ok', 'ok'])
  assert.equal(output.split('允许 read_file').length - 1, 3, output)
  assert.equal(output.split('模拟答复1').length - 1, 1, output)
  const current = inputs[1] as Record<string, unknown>[]
  assert.equal(current.length, 9)
  assert.deepEqual(current[1], reasoning)
  assert.match(JSON.stringify(current[2]), /模拟答复1/)
  assert.partialDeepStrictEqual(current.slice(3, 6), batch)
  assert.deepEqual(current.slice(6), [
    success,
    { type: 'function_call_output', call_id: 'call_second', output: '工具调用失败或被拒绝\n用户未授权读取并回传结果' },
    { type: 'function_call_output', call_id: 'call_third', output: '工具调用失败或被拒绝\n无法访问目标文件或目录' },
  ])
  const restored = inputs[2] as Record<string, unknown>[]
  assert.equal(restored.length, 10)
  assert.doesNotMatch(JSON.stringify(restored), /private-|reasoning/)
  assert.deepEqual(restored.slice(0, 2), [user('批量读取'), { role: 'assistant', content: '模拟答复1' }])
  assert.partialDeepStrictEqual(restored.slice(2, 5), batch)
  assert.deepEqual(restored.slice(5), [...current.slice(6), { role: 'assistant', content: '模拟答复2' }, user('继续')])
})

await test('OpenAI 连续请求写入和运行命令，分别审批，第二次续传仍保留第一次调用', async t => {
  const { output, inputs, cwd } = await run(t, ['ask', '生成并验证'], 'y\ny\n', ['write', 'verify', 'ok'])
  assert.match(output, /修改预览.*允许本次修改.*允许运行并将输出发送给模型.*模拟答复3/s)
  assert.equal(await readFile(join(cwd, 'generated.txt'), 'utf8'), 'fixture-created')
  const last = inputs[2] as { type: string, call_id: string, output: string }[]
  assert.deepEqual(last.slice(0, 3), inputs[1])
  assert.deepEqual(last.slice(1).map(item => [item.type, item.call_id]), [
    ['function_call', 'call_write'], ['function_call_output', 'call_write'],
    ['function_call', 'call_verify'], ['function_call_output', 'call_verify'],
  ])
  assert.partialDeepStrictEqual(JSON.parse(last[4]!.output), { exitCode: 0, stdout: 'fixture-created' })
})

await test('OpenAI 拒绝写入和命令时返回拒绝信息，磁盘不变', async t => {
  const { inputs, cwd } = await run(t, ['ask', '生成并验证'], 'n\nn\n', ['write', 'verify', 'ok'])
  assert.deepEqual((await readdir(cwd)).sort(), ['hidden.txt', 'note.txt'])
  assert.match(JSON.stringify(inputs[2]), /未获编辑授权.*未获命令执行授权/)
})

for (const reply of ['malformed', 'duplicate', 'interrupted', 'changed', 'unknown'] as const) {
  await test(`OpenAI ask 遇到 ${reply} 整批不申请审批、不执行、不续发`, async t => {
    const { output } = await run(t, ['ask', '读文件'], 'y\ny\n', [reply], 1)
    assert.doesNotMatch(output, /read_file|已批准的正文/)
  })
}

await test('OpenAI chat 手动摘要不携带工具和推理选项', async t => {
  const input = ('旧问题'.repeat(50) + '\n').repeat(6) + '/compact\n/exit\n'
  const { output } = await run(t, ['chat'], input, ['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'summary'])
  assert.match(output, /历史摘要已保存/)
})
