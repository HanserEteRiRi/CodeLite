import OpenAI from 'openai'
import { readTokenUsage, type TokenUsage } from './core/context.ts'
import type { ConnectionOptions, ModelSession, ProbeResult, SessionInput } from './model-provider.ts'
import { createModelSession, type Blocks } from './model-session.ts'
import { openAIInput, openAITools } from './openai-history.ts'
import { functionStream } from './openai-stream.ts'
import { modelFetch, type RetryPolicy } from './model-retry.ts'

interface ToolCatalog {
  tools: OpenAI.Responses.FunctionTool[]
  names: Map<string, string>
}

function createClient(config: ConnectionOptions, retry?: RetryPolicy) {
  if (!('apiKey' in config) || !config.apiKey) throw new Error('缺少 OpenAI API Key')
  const ignore = () => undefined
  return new OpenAI({
    apiKey: config.apiKey, baseURL: config.baseURL + '/v1',
    adminAPIKey: null, organization: null, project: null, webhookSecret: null,
    maxRetries: 0, fetchOptions: { redirect: 'manual' },
    ...(retry?.maxRetries && { fetch: modelFetch(retry) }),
    logLevel: 'off', logger: { debug: ignore, info: ignore, warn: ignore, error: ignore },
  })
}

class OutputLimit extends Error {}

function diagnostic(error: unknown, timedOut: boolean) {
  if (timedOut || error instanceof OpenAI.APIConnectionTimeoutError) return '模型请求超时'
  if (error instanceof OpenAI.APIConnectionError) return '无法连接模型服务，请检查网络和服务地址'
  if (error instanceof OpenAI.APIError && typeof error.status === 'number') {
    const status = error.status
    const hint = status >= 300 && status < 400 ? '未跟随重定向，请填写最终服务地址'
      : status === 401 || status === 403 ? '请核对 API Key 和模型访问权限'
      : status === 429 ? '请检查请求频率和可用额度'
      : status >= 500 ? '请稍后再试' : '请核对服务地址、Responses 协议和模型 ID'
    return `模型服务返回 HTTP ${status}，${hint}`
  }
  if (error instanceof OutputLimit) return '达到输出上限，未取得完整回复，推理也可能占用输出额度'
  return '模型回复不完整或格式无效'
}

async function receive(client: OpenAI, model: string, input: OpenAI.Responses.ResponseInput, maxTokens: number,
  signal: AbortSignal, instructions?: string, onText?: (chunk: string) => void, catalog?: ToolCatalog) {
  signal.throwIfAborted()
  const stream = await client.responses.create({
    model, input, ...(instructions !== undefined && { instructions }),
    ...(catalog && { tools: catalog.tools, include: ['reasoning.encrypted_content' as const] }),
    max_output_tokens: maxTokens, stream: true, store: false,
  }, { signal })
  let shown = ''
  const functions = functionStream()
  let completed: (ReturnType<typeof functions.finish> & { usage: TokenUsage | undefined }) | undefined
  for await (const event of stream) {
    signal.throwIfAborted()
    if (completed) throw new Error('结束后仍有事件')
    functions.observe(event)
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (typeof event.delta !== 'string') throw new Error('文本增量无效')
        shown += event.delta
        if (event.delta) onText?.(event.delta)
        break
      case 'error':
      case 'response.failed':
        throw new Error('请求失败')
      case 'response.incomplete':
        if (event.response.incomplete_details?.reason === 'max_output_tokens') throw new OutputLimit()
        throw new Error('回复不完整')
      case 'response.completed': {
        const { status, output, usage } = event.response
        if (status !== 'completed' || !Array.isArray(output)) throw new Error('结束状态无效')
        const result = functions.finish(output, catalog?.names, !!onText)
        if (shown && result.text !== shown) throw new Error('回复内容不一致')
        completed = { ...result, usage: readTokenUsage(usage) }
        break
      }
    }
  }
  signal.throwIfAborted()
  if (!completed) throw new Error('缺少结束事件')
  if (!shown && completed.text) onText?.(completed.text)
  return completed
}

export async function probeOpenAI(
  config: ConnectionOptions, prompt: string, maxTokens: number, signal: AbortSignal,
): Promise<ProbeResult> {
  try {
    const input: OpenAI.Responses.ResponseInput = [{ role: 'user', content: prompt }]
    const { usage } = await receive(createClient(config), config.model, input, maxTokens, signal)
    return { ok: true, capped: false, usage }
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false, reason: diagnostic(error, false) }
  }
}

export function createOpenAISession(input: SessionInput, restored?: unknown): ModelSession {
  const client = createClient(input, input.retry)
  const tools = openAITools(input.tools)
  const names = new Map(tools.map((tool, index) => [tool.name, input.tools[index]!.name]))
  if (names.size !== tools.length) throw new Error('OpenAI 工具名称冲突')
  // batches 在每次 startTurn 时重新创建。原生项只用于本轮续传，不进入存档或下一轮。
  const turns = new WeakMap<Map<string, Blocks>, Map<Blocks, OpenAI.Responses.ResponseInput>>()
  return createModelSession({ ...input, tools }, {
    diagnostic,
    async request({ system, messages, maxTokens, signal, turn }) {
      const active = (turn && turns.get(turn.batches)) ?? new Map<Blocks, OpenAI.Responses.ResponseInput>()
      const history = openAIInput(messages, active)
      const { text, calls, blocks, native, usage } = await receive(
        client, input.model, history, maxTokens, signal, system, turn?.onText, turn && { tools, names },
      )
      if (!calls.length) return { result: { type: 'final', text }, usage }
      if (!turn || calls.some(call => turn.batches.has(call.id))) throw new Error('调用 ID 重复或不允许调用')
      for (const call of calls) turn.batches.set(call.id, blocks)
      active.set(blocks, native)
      turns.set(turn.batches, active)
      return { result: { type: 'tools', calls }, usage }
    },
  }, restored)
}
