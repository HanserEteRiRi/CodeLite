import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))
const model = 'fixture-model'
const name = 'probe_value'
const id = 'call_private-probe'
const usage = { input_tokens: 4, output_tokens: 3 }

function sse(events: { type: string, [key: string]: unknown }[]) {
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function openai(text?: string) {
  const call = { type: 'function_call', name, call_id: id, id: 'fc_probe', arguments: '{}', status: 'completed' }
  const message = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }
  const position = { output_index: 0, item_id: call.id }
  return sse([
    ...text ? [{ type: 'response.output_text.delta', delta: text }] : [
      { type: 'response.output_item.added', output_index: 0, item: { ...call, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', ...position, delta: '{}' },
      { type: 'response.function_call_arguments.done', ...position, arguments: '{}' },
      { type: 'response.output_item.done', output_index: 0, item: call },
    ],
    { type: 'response.completed', response: { status: 'completed', output: [text ? message : call], usage } },
  ])
}

function anthropic(text?: string) {
  const block = text ? { type: 'text', text: '' } : { type: 'tool_use', id, name, input: {} }
  const delta = text ? { type: 'text_delta', text } : { type: 'input_json_delta', partial_json: '{}' }
  return sse([
    { type: 'message_start', message: { id: 'msg_probe', type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: text ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ])
}

interface Body {
  tools: { name: string, parameters?: object, input_schema?: object }[]
  input?: { type: string, call_id: string, output: string }[]
  messages?: { content: { type: string, tool_use_id: string, content: string }[] }[]
  max_tokens?: number
  max_output_tokens?: number
  stream: boolean
  store?: boolean
}

type Scenario = 'cancel' | 'success' | 'decline' | 'error' | 'wrong'

async function run(t: TestContext, provider: 'openai' | 'anthropic', scenario: Scenario) {
  const home = await mkdtemp(join(tmpdir(), 'codelite-tool-probe-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'project')
  await mkdir(cwd)
  await writeFile(join(cwd, 'AGENTS.md'), 'private-project')
  const responses = provider === 'openai'
  const stream = responses ? openai : anthropic
  const bodies: Body[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw) as Body
      bodies.push(body)
      if (scenario === 'error' || bodies.length > 2) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'private-error' } }))
        return
      }
      const value = responses ? body.input?.at(-1)?.output : body.messages?.at(-1)?.content[0]?.content
      let text = scenario === 'decline' ? 'private-refusal' : undefined
      if (bodies.length === 2) text = scenario === 'wrong' ? 'private-wrong' : value
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(stream(text))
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
  const prefix = provider.toUpperCase()
  const child = spawn(process.execPath, [entry, 'config', 'test', '--tools'], {
    cwd, timeout: 15000, windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
      CODELITE_PROVIDER: provider, [prefix + '_MODEL']: model, [prefix + '_API_KEY']: 'private-key',
      [prefix + '_BASE_URL']: origin + '/private-path',
    },
  })
  let prompt = ''
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (!prompt && output.includes('[y/N]')) {
        prompt = output
        child.stdin.end(scenario === 'cancel' ? '\n' : 'y\n')
      }
    })
  }
  const [code] = await once(child, 'close') as [number | null]
  assert.doesNotMatch(output, /private-|codelite-tool-probe-/)
  assert.equal(code, scenario === 'cancel' || scenario === 'success' ? 0 : 1, output)
  assert.ok(prompt.includes(origin) && prompt.includes(model), prompt)
  assert.match(prompt, /计费|费用/)
  assert.match(prompt, /最多.{0,8}[2两]\s*次/)
  assert.match(prompt, /每次.{0,12}512/)
  assert.deepEqual(await readdir(cwd), ['AGENTS.md'])
  assert.deepEqual(await readdir(home), ['project'])
  assert.equal(bodies.length, { cancel: 0, success: 2, decline: 1, error: 1, wrong: 2 }[scenario])
  if (scenario === 'cancel') return
  assert.match(output, scenario === 'success' ? /工具检测成功/ : /工具检测失败/)
  if (scenario === 'success') assert.match(output, /输入 8 · 输出 6 Token/)
  for (const body of bodies) {
    assert.doesNotMatch(JSON.stringify(body), /private-project|private-key|codelite-tool-probe-/)
    assert.equal(body.stream, true)
    assert.equal(responses ? body.max_output_tokens : body.max_tokens, 512)
    if (responses) assert.equal(body.store, false)
  }
  const tools = bodies[0]!.tools
  assert.deepEqual(tools.map(tool => tool.name), [name])
  const schema = responses ? tools[0]!.parameters : tools[0]!.input_schema
  assert.deepEqual(schema, { type: 'object', properties: {}, additionalProperties: false })
  const second = bodies[1]
  if (!second) return
  const result = responses ? second.input?.at(-1) : second.messages?.at(-1)?.content[0]
  assert.ok(result)
  assert.equal(result.type, responses ? 'function_call_output' : 'tool_result')
  assert.equal('call_id' in result ? result.call_id : result.tool_use_id, id)
  const value = 'output' in result ? result.output : result.content
  assert.match(value, /^[0-9a-f]{12}$/)
  assert.ok(!output.includes(value) && !JSON.stringify(bodies[0]).includes(value))
}

for (const provider of ['openai', 'anthropic'] as const) {
  for (const scenario of ['cancel', 'success', 'decline', 'error', 'wrong'] as const) {
    await test(`config test --tools · ${provider} · ${scenario}`, t => run(t, provider, scenario))
  }
}
