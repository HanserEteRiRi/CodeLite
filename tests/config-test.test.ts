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
const apiKey = 'loopback-only-key'

function stream(truncated: boolean) {
  const events = [
    { type: 'message_start', message: {
      id: 'msg_test', type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 0 },
    } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'private-reply' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]
  if (truncated) events.pop()
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

async function fixture(t: TestContext, response: number | 'truncated' = 200) {
  const home = await mkdtemp(join(tmpdir(), 'codelite-probe-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'project')
  await mkdir(cwd)
  await writeFile(join(cwd, 'AGENTS.md'), 'private-project')
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      requests.push({
        method: req.method, path: req.url, body: body && JSON.parse(body) as unknown,
        // 锁定的 SDK 将 apiKey 放入 Bearer 认证头，不应另外发送第二份凭证。
        authenticated: req.headers.authorization === 'Bearer ' + apiKey && req.headers['x-api-key'] === undefined,
      })
      if (response === 200 || response === 'truncated') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(stream(response === 'truncated'))
      } else {
        res.writeHead(response, { 'Content-Type': 'application/json', Location: '/private-redirect' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'private-error ' + apiKey } }))
      }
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

  async function run(
    input: string, status: number, mode?: 'missing' | 'extra' | 'interactive' | 'unknown',
    args = mode === 'extra' ? ['config', 'test', 'private-extra'] : ['config', 'test'],
  ) {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd, timeout: 15000, windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
        ANTHROPIC_BASE_URL: origin + '/private-path',
        CODELITE_PROVIDER: mode === 'unknown' ? 'private-provider' : undefined,
        ANTHROPIC_MODEL: mode === 'missing' ? '' : model, ANTHROPIC_API_KEY: mode === 'missing' ? '' : apiKey,
      },
    })
    let output = ''
    let prompt = ''
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk
        if (mode === 'interactive' && !prompt && output.includes('[y/N]')) {
          prompt = output
          child.stdin.end(input)
        }
      })
    }
    if (mode !== 'interactive') child.stdin.end(input)
    const [code] = await once(child, 'close') as [number | null]
    assert.doesNotMatch(output, /private-|loopback-only-key/)
    assert.equal(code, status, output)
    if (mode === 'interactive') {
      assert.ok(prompt.includes(origin) && prompt.includes(model), prompt)
      assert.match(prompt, /Anthropic Messages/)
      assert.match(prompt, /计费|收费|费用/)
    }
    assert.deepEqual(await readdir(cwd), ['AGENTS.md'])
    assert.deepEqual(await readdir(home), ['project'])
    return output
  }
  return { run, requests }
}

await test('未知协议在发请求前报错，隐藏协议值和凭证', async t => {
  const { run, requests } = await fixture(t)
  for (const args of [['config', 'show'], ['ask', 'hello'], ['chat'], ['config', 'test']]) {
    assert.match(await run('y\n', 1, 'unknown', args), /CODELITE_PROVIDER/)
  }
  assert.deepEqual(requests, [])
})

await test('config test 确认前说明目标与费用，只发送一次固定探测并隐藏回复', async t => {
  const { run, requests } = await fixture(t)
  const output = await run('y\n', 0, 'interactive')
  assert.match(output, /连接成功/)
  assert.match(output, /\d+\s*ms/)
  assert.match(output, /输入 4 · 输出 3 Token/)
  assert.deepEqual(requests, [{
    method: 'POST', path: '/private-path/v1/messages', authenticated: true,
    body: { model, stream: true, max_tokens: 8, messages: [{ role: 'user', content: 'Reply with OK.' }] },
  }])
})

await test('config test 回车或 EOF 取消，配置缺失或多余参数报错，均不请求', async t => {
  const { run, requests } = await fixture(t)
  for (const input of ['\n', '']) assert.doesNotMatch(await run(input, 0), /连接成功/)
  assert.match(await run('y\n', 1, 'missing'), /ANTHROPIC_MODEL/)
  await run('y\n', 1, 'extra')
  assert.deepEqual(requests, [])
})

for (const [response, hint] of [
  [401, /认证失败/], [403, /权限/], [404, /模型 ID/], [429, /频率/],
  [503, /网关/], [307, /未跟随重定向/], ['truncated', /不完整|格式无效/],
] as const) {
  await test(`config test 遇到 ${response} 安全退出，不重试或跟随跳转`, async t => {
    const { run, requests } = await fixture(t, response)
    const output = await run('y\n', 1)
    assert.doesNotMatch(output, /连接成功/)
    assert.match(output, hint)
    if (response !== 'truncated') assert.ok(output.includes(String(response)), output)
    assert.equal(requests.length, 1)
  })
}
