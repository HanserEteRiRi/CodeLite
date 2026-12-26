import { MAX_OUTPUT_TOKENS } from './core/context.ts'
import { DEFAULT_MAX_STEPS } from './core/agent.ts'

export const anthropicSettings = {
  id: 'anthropic', prefix: 'ANTHROPIC', file: 'model.json', defaultURL: 'https://api.anthropic.com',
} as const
export const openAISettings = {
  id: 'openai', prefix: 'OPENAI', file: 'openai.json', defaultURL: 'https://api.openai.com',
} as const
export type Profile = typeof anthropicSettings | typeof openAISettings

export interface Settings {
  model: string
  baseURL: string
  contextWindow: number
  autoCompact: boolean
}

export interface Saved extends Settings {
  version: 1
  protectedCredential?: string
}

export type Credential = { authToken: string } | { apiKey: string }

export class ConfigError extends Error {}

// 运行上限只来自本次进程，避免保存或切换模型时意外改变费用策略。
export function runLimits(env: NodeJS.ProcessEnv) {
  const steps = env.CODELITE_MAX_STEPS?.trim() ?? String(DEFAULT_MAX_STEPS)
  const retries = env.CODELITE_MAX_RETRIES?.trim() ?? '0'
  if (!/^(?:[1-9]|[1-4]\d|50)$/.test(steps)) throw new ConfigError('CODELITE_MAX_STEPS 需要 1 到 50 的整数。')
  if (!/^[0-3]$/.test(retries)) throw new ConfigError('CODELITE_MAX_RETRIES 需要 0 到 3 的整数。')
  return { maxSteps: Number(steps), maxRetries: Number(retries) }
}

export function normalizeURL(raw: string, profile: Profile) {
  const url = URL.parse(raw)
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || url.username || url.password || /[?#]/.test(raw) ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new ConfigError(`${profile.prefix}_BASE_URL 需要 HTTPS 服务地址，只有本机回环地址可使用 HTTP。`)
  }
  const baseURL = url.href.replace(/\/+$/, '').replace(/\/v1$/, '')
  if (baseURL.endsWith('/') || baseURL.endsWith('/v1') || baseURL.length > 4096) {
    throw new ConfigError(`请检查 ${profile.prefix}_BASE_URL 的长度和末尾路径。`)
  }
  return baseURL
}

export function checkModel(model: string, profile: Profile) {
  if (!model || model.length > 256 || /[\p{Cc}\p{Cf}\s]/u.test(model)) {
    throw new ConfigError(`${profile.prefix}_MODEL 需要无空白或控制字符的模型 ID。`)
  }
  return model
}

export function parseWindow(value: string) {
  const size = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(size) || size <= MAX_OUTPUT_TOKENS) {
    throw new ConfigError(`CODELITE_CONTEXT_WINDOW 必须是大于 ${MAX_OUTPUT_TOKENS} 的十进制安全整数。`)
  }
  return size
}

export function parseCompact(value: string) {
  if (value !== '0' && value !== '1') throw new ConfigError('CODELITE_AUTO_COMPACT 需要 0 或 1。')
  return value === '1'
}

export function parseSaved(bytes: Buffer | undefined, profile: Profile): Saved | undefined {
  if (!bytes) return
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
  const keys = ['version', 'model', 'baseURL', 'contextWindow', 'autoCompact', 'protectedCredential']
  const saved = data as Partial<Saved>
  if (Object.keys(data).some(key => !keys.includes(key)) || saved.version !== 1 ||
      typeof saved.model !== 'string' || !saved.model || typeof saved.baseURL !== 'string' ||
      normalizeURL(saved.baseURL, profile) !== saved.baseURL || typeof saved.contextWindow !== 'number' ||
      typeof saved.autoCompact !== 'boolean' || (saved.protectedCredential !== undefined &&
      (typeof saved.protectedCredential !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(saved.protectedCredential)))) {
    throw new Error()
  }
  checkModel(saved.model, profile)
  parseWindow(String(saved.contextWindow))
  return saved as Saved
}
