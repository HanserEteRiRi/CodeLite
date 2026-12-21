import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runAgentTurn, type AgentOptions } from '../src/core/agent.ts'
import type { ReviewCommand } from '../src/core/approval.ts'
import { createMockModel } from '../src/core/mock-model.ts'
import { createToolRegistry } from '../src/core/tools.ts'
import { replayTurn, type ToolCall } from '../src/core/turn.ts'
import { createCommandTool } from '../src/tools/command.ts'

const allow: ReviewCommand = ({ requestId }) => Promise.resolve({ requestId, decision: 'once' })
const command = 'node'
const script = (code: string) => ({ command, args: ['-e', code] })

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'codelite-command-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { executeTool } = createToolRegistry([await createCommandTool(root)])
  async function run(
    inputs: ToolCall['input'][],
    options: Pick<AgentOptions, 'reviewCommand' | 'signal'> = { reviewCommand: allow },
  ) {
    const calls = inputs.map((input, i) => ({ id: String(i), name: 'run_command', input }))
    const model = createMockModel([{ type: 'tools', calls }, { type: 'final', text: '结束' }])
    const events = await runAgentTurn({ turnId: 't1', userMessage: '运行', model, executeTool, ...options })
    return replayTurn(events)
  }
  return { root, run }
}

await test('已批准的项目命令也不继承模型凭证', async t => {
  const { run } = await fixture(t)
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY']
  const env = process.env
  try {
    process.env = { ...env, ...Object.fromEntries(keys.map(key => [key, 'fixture'])) }
    const turn = await run([script(`if (${JSON.stringify(keys)}.some(key => key in process.env)) process.exit(1)`)])
    assert.equal(turn.tools[0]?.status, 'success')
  } finally {
    process.env = env
  }
})

await test('逐次审批可执行文件、参数和目录，参数保持原义，拒绝或过期响应不执行', async t => {
  const { root, run } = await fixture(t)
  const cwd = join(root, '工作区')
  await mkdir(cwd)
  const value = '空 格 & | * $HOME'
  const args = ['-e', "require('node:fs').appendFileSync('log', process.argv[1])", value]
  const input = { command, cwd: '工作区', args }
  const missing = await run([input], {})
  assert.equal(missing.tools[0]?.status, 'denied')
  assert.deepEqual(await readdir(cwd), [])
  const reviews: Parameters<ReviewCommand>[0][] = []
  const turn = await run([input, input, input], {
    reviewCommand(request) {
      reviews.push(request)
      return Promise.resolve({
        requestId: reviews.length === 3 ? reviews[0]?.requestId ?? '' : request.requestId,
        decision: reviews.length === 2 ? 'deny' : 'once',
      })
    },
  })
  assert.deepEqual(turn.tools.map(tool => tool.status), ['success', 'denied', 'denied'])
  assert.deepEqual(reviews.map(r => r.callId), ['0', '1', '2'])
  assert.equal(new Set(reviews.map(r => r.requestId)).size, 3)
  const first = reviews[0]
  assert.ok(first && isAbsolute(first.executable))
  assert.equal(first.turnId, 't1')
  assert.equal(first.cwd, await realpath(cwd))
  assert.deepEqual(first.args, args)
  assert.equal(first.timeoutMs, 30000)
  assert.equal(await readFile(join(cwd, 'log'), 'utf8'), value)
})

await test('非零退出保留退出码并分开记录标准输出和错误输出', async t => {
  const { run } = await fixture(t)
  const turn = await run([script("process.stdout.write('输出'); process.stderr.write('错误'); process.exitCode = 7")])
  const result = turn.tools[0]
  assert.equal(result?.status, 'error')
  assert.deepEqual(JSON.parse(result.output), {
    outcome: 'exited', exitCode: 7, stdout: '输出', stderr: '错误', truncated: false,
  })
})

await test('标准输出与错误输出共用 64 KiB 上限', async t => {
  const { run } = await fixture(t)
  const turn = await run([script("process.stdout.write('a'.repeat(40000)); process.stderr.write('b'.repeat(40000))")])
  const result = turn.tools[0]
  assert.equal(result?.status, 'success')
  const data: unknown = JSON.parse(result.output)
  assert.ok(data && typeof data === 'object' && 'stdout' in data && 'stderr' in data)
  assert.ok(typeof data.stdout === 'string' && typeof data.stderr === 'string')
  assert.equal(Buffer.byteLength(data.stdout + data.stderr), 64 * 1024)
  assert.partialDeepStrictEqual(data, { truncated: true, outcome: 'exited', exitCode: 0 })
})

await test('超时终止前台程序并报告错误', async t => {
  const { run } = await fixture(t)
  const turn = await run([{ ...script('setTimeout(() => {}, 5000)'), timeoutMs: 100 }])
  const result = turn.tools[0]
  assert.equal(result?.status, 'error')
  assert.partialDeepStrictEqual(JSON.parse(result.output), { outcome: 'timeout' })
})

await test('程序启动后取消回合，工具记录取消结果', async t => {
  const { root, run } = await fixture(t)
  const controller = new AbortController()
  const timer = setInterval(() => {
    if (existsSync(join(root, 'ready'))) controller.abort()
  }, 20)
  t.after(() => clearInterval(timer))
  const input = script("require('node:fs').writeFileSync('ready', ''); setTimeout(() => {}, 10000)")
  const turn = await run([input], { reviewCommand: allow, signal: controller.signal })
  assert.equal(turn.status, 'cancelled')
  const result = turn.tools[0]
  assert.equal(result?.status, 'cancelled')
  assert.partialDeepStrictEqual(JSON.parse(result.output), { outcome: 'cancelled' })
})

await test('越界目录和无效命令参数在审批前被拦截', async t => {
  const { root, run } = await fixture(t)
  const invalid = [
    {}, { command: 'node --version' }, { command: process.execPath }, { command, args: [1] },
    { command, timeoutMs: 0 }, { command, timeoutMs: 1.5 }, { command, timeoutMs: 120001 },
    { command, extra: true },
  ]
  let reviews = 0
  const turn = await run([...invalid, { command, cwd: '..' }, { command, cwd: root }], {
    reviewCommand({ requestId }) {
      reviews++
      return Promise.resolve({ requestId, decision: 'deny' })
    },
  })
  assert.equal(reviews, 0)
  assert.deepEqual(turn.tools.map(tool => tool.status), [...invalid.map(() => 'error'), 'denied', 'denied'])
})

await test('审批期间工作目录被同名新目录替换时拒绝启动', async t => {
  const { root, run } = await fixture(t)
  const cwd = join(root, 'work')
  const original = join(root, 'original')
  await mkdir(cwd)
  const input = { ...script("require('node:fs').writeFileSync('marker', '已启动')"), cwd: 'work' }
  const turn = await run([input], {
    async reviewCommand(request) {
      await rename(cwd, original)
      await mkdir(cwd)
      return allow(request)
    },
  })
  assert.equal(turn.tools[0]?.status, 'denied')
  assert.deepEqual(await readdir(cwd), [])
  assert.deepEqual(await readdir(original), [])
})
