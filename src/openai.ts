import OpenAI from 'openai'
import { readTokenUsage, type TokenUsage } from './core/context.ts'
import type { ConnectionOptions, ModelSession, ProbeResult, SessionInput } from './model-provider.ts'
import { createModelSession } from './model-session.ts'

type TextMessage = { role: 'user' | 'assistant', content: string }

function createClient(config: ConnectionOptions) {
  if (!('apiKey' in config) || !config.apiKey) throw new Error('缺少 OpenAI API Key')
  const ignore = () => undefined
  return new OpenAI({
    apiKey: config.apiKey, baseURL: config.baseURL + '/v1',
    adminAPIKey: null, organization: null, project: null, webhookSecret: null,
    maxRetries: 0, fetchOptions: { redirect: 'manual' },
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

async function receive(client: OpenAI, model: string, input: TextMessage[], maxTokens: number,
  signal: AbortSignal, instructions?: string, onText?: (chunk: string) => void) {
  signal.throwIfAborted()
  const stream = await client.responses.create({
    model, input, ...(instructions !== undefined && { instructions }),
    max_output_tokens: maxTokens, stream: true, store: false,
  }, { signal })
  let shown = ''
  let completed: { text: string, usage: TokenUsage | undefined } | undefined
  for await (const event of stream) {
    signal.throwIfAborted()
    if (completed) throw new Error('结束后仍有事件')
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
        let text = ''
        for (const item of output) {
          if (item.type === 'reasoning') continue
          if (item.type !== 'message' || item.role !== 'assistant' || item.status !== 'completed' ||
              !Array.isArray(item.content)) throw new Error('不支持的输出')
          for (const part of item.content) {
            const value = part.type === 'output_text' ? part.text :
              part.type === 'refusal' && onText ? part.refusal : undefined
            if (typeof value !== 'string') throw new Error('非文本回复')
            text += value
          }
        }
        // 终端可以提前显示增量，但只有完整且一致的最终文本才可进入下一轮。
        if (!text.trim() || (shown && text !== shown)) throw new Error('回复内容不一致')
        completed = { text, usage: readTokenUsage(usage) }
        break
      }
    }
  }
  signal.throwIfAborted()
  if (!completed) throw new Error('缺少结束事件')
  if (!shown) onText?.(completed.text)
  return completed
}

export async function probeOpenAI(
  config: ConnectionOptions, prompt: string, maxTokens: number, signal: AbortSignal,
): Promise<ProbeResult> {
  try {
    const input: TextMessage[] = [{ role: 'user', content: prompt }]
    const { usage } = await receive(createClient(config), config.model, input, maxTokens, signal)
    return { ok: true, capped: false, usage }
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false, reason: diagnostic(error, false) }
  }
}

export function createOpenAISession(input: SessionInput, restored?: unknown): ModelSession {
  const client = createClient(input)
  return createModelSession({ ...input, tools: [] }, {
    diagnostic,
    async request({ system, messages, maxTokens, signal, turn }) {
      const history = messages.map(({ role, content }) => {
        if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') throw new Error('只支持文本对话')
        return { role, content }
      })
      const { text, usage } = await receive(client, input.model, history, maxTokens, signal, system, turn?.onText)
      return { result: { type: 'final', text }, usage }
    },
  }, restored)
}
