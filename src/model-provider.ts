import type { ContextBudget, TokenUsage } from './core/context.ts'
import type { Model } from './core/model.ts'
import type { TurnEvent } from './core/turn.ts'
import { ConfigError, type Credential } from './model-settings.ts'
import type { RetryPolicy } from './model-retry.ts'

export type ConnectionOptions = { model: string, baseURL: string } & Credential

export interface ModelTool {
  name: string
  description: string
  inputSchema: Record<string, unknown> & { type: 'object' }
}

export type SessionInput = ConnectionOptions & {
  systemPrompt: (snipBoundary: number) => string
  tools: ModelTool[]
  onText: (chunk: string) => void
  onError: (safeMessage: string) => void
  contextWindow: number
  maxOutputTokens?: number
  retry?: RetryPolicy
  autoCompact: boolean
  compactableTools: ReadonlySet<string>
  onUsage: (usage: TokenUsage) => void
  onBudget: (budget: ContextBudget) => void
  onCompact: (count: number, savedBytes: number) => void
  onSnip: (count: number, savedTokens: number) => void
  onSummary: (message: string) => void
}

export interface ModelSession {
  startTurn(): Model & {
    remember(events: readonly TurnEvent[]): { summarized: boolean, snipped: boolean }
  }
  checkpoint(): object
  readonly messageCount: number
  compact(signal: AbortSignal): Promise<{ changed: boolean, message: string }>
  context(): ContextBudget
  clear(): void
}

export type ProbeResult =
  | { ok: true, capped: boolean, usage: TokenUsage | undefined }
  | { ok: false, reason: string }

export interface ModelProvider {
  readonly id: string
  readonly label: string
  readonly probeTokens: number
  probe(config: ConnectionOptions, prompt: string, signal: AbortSignal): Promise<ProbeResult>
  createSession(input: SessionInput, restored?: unknown): Promise<ModelSession>
}

// 只加载代码中明确注册的协议。环境变量不能指定模块路径或触发自动回退。
export const anthropicProvider: ModelProvider = {
  id: 'anthropic',
  label: 'Anthropic Messages',
  probeTokens: 8,
  async probe(config, prompt, signal) {
    const { probeAnthropic } = await import('./anthropic-client.ts')
    return probeAnthropic(config, prompt, this.probeTokens, signal)
  },
  async createSession(input, restored) {
    const { createAnthropicSession } = await import('./anthropic.ts')
    return createAnthropicSession(input, restored)
  },
}

export const openaiProvider: ModelProvider = {
  id: 'openai',
  label: 'OpenAI Responses',
  probeTokens: 64,
  async probe(config, prompt, signal) {
    const { probeOpenAI } = await import('./openai.ts')
    return probeOpenAI(config, prompt, this.probeTokens, signal)
  },
  async createSession(input, restored) {
    const { createOpenAISession } = await import('./openai.ts')
    return createOpenAISession(input, restored)
  },
}

export function selectProvider(env: NodeJS.ProcessEnv): ModelProvider {
  const id = env.CODELITE_PROVIDER?.trim()
  if (!id || id === anthropicProvider.id) return anthropicProvider
  if (id === openaiProvider.id) return openaiProvider
  throw new ConfigError('CODELITE_PROVIDER 仅支持 anthropic 或 openai，未加载其他协议。')
}
