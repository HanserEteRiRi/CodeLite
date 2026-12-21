import Anthropic from '@anthropic-ai/sdk'
import type { MessageStream } from '@anthropic-ai/sdk/lib/MessageStream'

export interface ConnectionOptions {
  model: string
  baseURL: string
  apiKey?: string
  authToken?: string
}

export function createClient(options: ConnectionOptions) {
  const ignoreLog = () => undefined
  return new Anthropic({
    baseURL: options.baseURL,
    apiKey: options.apiKey ?? null,
    authToken: options.authToken ?? null,
    maxRetries: 0,
    logLevel: 'off',
    logger: { debug: ignoreLog, info: ignoreLog, warn: ignoreLog, error: ignoreLog },
    fetchOptions: { redirect: 'manual' },
  })
}

export async function receiveMessage(
  stream: MessageStream,
  active: AbortSignal,
  onText?: (chunk: string) => void,
) {
  let index = 0
  let open = false
  let json = ''
  let complete = false
  if (onText) stream.on('text', onText)
  stream.on('streamEvent', event => {
    if (complete || ('index' in event && event.index !== index)) throw new Error('流顺序无效')
    switch (event.type) {
      case 'content_block_start':
        if (open) throw new Error('内容块未结束')
        open = true
        json = ''
        break
      case 'content_block_delta':
        if (!open) throw new Error('缺少内容块')
        if (event.delta.type === 'input_json_delta') json += event.delta.partial_json
        break
      case 'content_block_stop':
        if (!open) throw new Error('缺少内容块')
        // SDK 流式输入允许部分 JSON，执行前须确认完整语法。
        if (json) JSON.parse(json)
        open = false
        index++
        break
      case 'message_stop':
        complete = !open
        break
    }
  })
  const message = await stream.finalMessage()
  active.throwIfAborted()
  if (!complete || index !== message.content.length) throw new Error('流未完整结束')
  return message
}

function httpHint(status: number) {
  if (status >= 300 && status < 400) return '未跟随重定向，请填写最终服务地址'
  if (status === 400 || status === 422) return '请检查模型 ID 和 Messages 请求格式是否受支持'
  if (status === 401) return '认证失败，请核对凭证和认证方式'
  if (status === 403) return '访问被拒绝，请检查模型和服务权限'
  if (status === 404) return '请核对服务地址、Messages 路径和模型 ID'
  if (status === 429) return '请检查请求频率和可用额度，稍后再试'
  if (status >= 500) return '模型服务或网关异常，请稍后再试'
  return '请核对服务配置'
}

export function diagnostic(error: unknown, timedOut: boolean) {
  if (timedOut || error instanceof Anthropic.APIConnectionTimeoutError) return '模型请求超时'
  if (error instanceof Anthropic.APIConnectionError) return '无法连接模型服务，请检查网络和服务地址'
  if (error instanceof Anthropic.APIError && typeof error.status === 'number') {
    return `模型服务返回 HTTP ${error.status}，${httpHint(error.status)}`
  }
  return '模型回复不完整或格式无效'
}
