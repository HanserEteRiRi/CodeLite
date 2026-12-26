import { randomUUID } from 'node:crypto'
import { runAgentTurn } from './core/agent.ts'
import type { ReviewCommand, ReviewEdit } from './core/approval.ts'
import type { ContextBudget, TokenUsage } from './core/context.ts'
import { createResultProjection } from './core/result-budget.ts'
import { createToolRegistry } from './core/tools.ts'
import { replayTurn, type ToolCall, type TurnEvent } from './core/turn.ts'
import type { AgentMcpTool } from './mcp-agent.ts'
import type { ModelConfig } from './model-config.ts'
import type { ModelTool } from './model-provider.ts'
import type { RetryPolicy } from './model-retry.ts'
import { createSystemPrompt } from './system-prompt.ts'
import { openSessionLog, type SessionEventType } from './session-store.ts'
import { askUserTool } from './tools/ask-user.ts'
import { createCommandTool } from './tools/command.ts'
import { createFileTools } from './tools/files.ts'
import { createSkillTools, type SkillAccess } from './tools/load-skill.ts'
import { createResultStore } from './tools/tool-results.ts'

// 协议声明只用于指导模型组织参数，执行前仍由每个工具自身校验。
const string = { type: 'string' }
const nonempty = { type: 'string', minLength: 1 }
const integer = (minimum: number, maximum?: number) => ({ type: 'integer', minimum, maximum })
const schema = (properties: Record<string, unknown>, required: string[] = []): ModelTool['inputSchema'] =>
  ({ type: 'object', properties, required, additionalProperties: false })
const page = { path: nonempty, offset: integer(0) }
const replacement = { search: nonempty, replace: string, replaceAll: { type: 'boolean' } }
const schemas: Record<string, ModelTool['inputSchema']> = {
  ask_user: schema({ question: nonempty }, ['question']),
  load_skill: schema({ name: nonempty }, ['name']),
  read_skill_reference: schema({ name: nonempty, path: nonempty }, ['name', 'path']),
  list_files: schema({ ...page, limit: integer(1, 200) }),
  read_file: schema({ ...page, limit: integer(1, 20000) }, ['path']),
  read_tool_result: schema({ ref: nonempty, offset: integer(0), limit: integer(1, 2000) }, ['ref']),
  grep_files: schema({
    path: nonempty, pattern: nonempty, regex: { type: 'boolean' }, limit: integer(1, 200),
  }, ['pattern']),
  write_file: schema({ path: nonempty, content: string }, ['path', 'content']),
  edit_file: schema({ path: nonempty, ...replacement }, ['path', 'search', 'replace']),
  patch_file: schema({
    path: nonempty,
    replacements: { type: 'array', minItems: 1, items: schema(replacement, ['search', 'replace']) },
  }, ['path', 'replacements']),
  run_command: schema({
    command: nonempty, args: { type: 'array', items: string }, cwd: nonempty, timeoutMs: integer(1, 120000),
  }, ['command']),
}

interface AskOptions {
  maxSteps?: number
  retry?: RetryPolicy
  mcpTools?: readonly AgentMcpTool[]
  skills?: SkillAccess
  projectInstructions?: string
  signal: AbortSignal
  reviewEdit: ReviewEdit
  reviewCommand: ReviewCommand
  confirmRead: (call: ToolCall) => Promise<boolean>
  onEvent: (event: TurnEvent) => void
  onText: (chunk: string) => void
  onError: (message: string) => void
  onBudget?: (budget: ContextBudget) => void
  onUsage?: (usage: TokenUsage) => void
  onPreview?: (bytes: number, saved: boolean) => void
  onCompact?: (count: number, savedBytes: number) => void
  onSnip?: (count: number, savedTokens: number) => void
  onSummary?: (message: string) => void
}

export async function createChat(config: ModelConfig, options: AskOptions, save?: { resume?: string }) {
  const root = process.cwd()
  const store = createResultStore()
  const skills = options.skills && createSkillTools(options.skills)
  const external = options.mcpTools ?? []
  const inputs = new Map(external.map(tool => [tool.name, tool.inputSchema]))
  const { catalog, executeTool, compactableTools } = createToolRegistry([
    askUserTool, ...await createFileTools(root), await createCommandTool(root), store.tool,
    ...(skills?.tools ?? []),
    ...external,
  ])
  const tools = catalog.map(tool => {
    const inputSchema = inputs.get(tool.name) ?? schemas[tool.name]
    if (!inputSchema) throw new Error('工具缺少参数声明')
    return { ...tool, inputSchema }
  })
  const { provider, ...connection } = config
  const log = save && await openSessionLog({
    workspace: root, provider: provider.id, model: config.model, baseURL: config.baseURL, ...save,
  })
  const systemPrompt = createSystemPrompt({
    tools,
    ...(options.projectInstructions && { projectInstructions: options.projectInstructions }),
    ...(options.skills && { skills: options.skills.catalog.entries }),
  })
  const session = await provider.createSession({
    ...(options.retry && { retry: options.retry }),
    ...connection, systemPrompt, tools, compactableTools, onText: options.onText, onError: options.onError,
    onCompact: (count, savedBytes) => options.onCompact?.(count, savedBytes),
    onSnip: (count, savedTokens) => options.onSnip?.(count, savedTokens),
    onSummary: message => options.onSummary?.(message),
    onBudget: budget => options.onBudget?.(budget),
    onUsage: usage => options.onUsage?.(usage),
  }, log?.restored)
  let busy = false

  async function persist(type: SessionEventType, metadata?: object) {
    if (!log) return
    try {
      if (type === 'turn' || type === 'summary' || type === 'clear') {
        await log.append(type, { ...session.checkpoint(), ...metadata })
      } else {
        await log.append(type, metadata)
      }
    } catch (error) {
      options.onError('会话写入失败，将停止对话。请核对工作区，已执行的操作不会自动撤销。')
      throw error
    }
  }

  function ensureIdle() {
    if (busy) throw new Error('当前回合尚未结束')
  }

  function cleanupFailed() {
    options.onError('未能完全清理本次会话的临时工具结果，本机临时目录中可能仍有副本。')
  }

  async function send(prompt: string) {
    ensureIdle()
    busy = true
    skills?.reset()
    const refs: string[] = []
    let remembered = false
    try {
      await persist('begin')
      const model = session.startTurn()
      const project = createResultProjection(async output => {
        const bytes = Buffer.byteLength(output)
        try {
          const ref = await store.save(output)
          refs.push(ref)
          options.onPreview?.(bytes, true)
          return ref
        } catch (error) {
          options.onPreview?.(bytes, false)
          throw error
        }
      })
      const events = await runAgentTurn({
        ...(options.maxSteps !== undefined && { maxSteps: options.maxSteps }),
        turnId: randomUUID(), userMessage: prompt,
        model: {
          async respond(messages, signal) {
            return model.respond(await project(messages), signal)
          },
        },
        signal: options.signal, onEvent: options.onEvent,
        ...(log && {
          onToolStart: tool => persist('tool-start', tool),
          onToolEnd: tool => persist('tool-end', tool),
        }),
        reviewEdit: options.reviewEdit, reviewCommand: options.reviewCommand,
        async executeTool(call, signal, permissions) {
          if (['list_files', 'read_file', 'grep_files', 'read_tool_result'].includes(call.name) &&
              !await options.confirmRead(call)) {
            return { status: 'denied', output: '用户未授权读取并回传结果' }
          }
          return executeTool(call, signal, permissions)
        },
      })
      const turn = replayTurn(events)
      if (turn.status === 'completed' || turn.status === 'waiting') {
        const boundaries = model.remember(await project(events))
        await persist('turn', {
          ...boundaries,
          toolStatuses: turn.tools.map(({ call, status }) => ({ id: call.id, status })),
        })
        remembered = true
      } else if (turn.status === 'failed' || turn.status === 'cancelled') {
        // 失败回合只记执行状态，不保存未提交的提问、草稿、参数或工具输出。
        await persist('stopped', {
          status: turn.status, reason: turn.reason,
          tools: turn.tools.map(({ call, status }) => ({ id: call.id, name: call.name, status })),
        })
      }
      return turn
    } finally {
      if (!remembered) await store.discard(refs).catch(cleanupFailed)
      busy = false
    }
  }

  async function clear() {
    ensureIdle()
    busy = true
    try {
      session.clear()
      skills?.reset()
      await persist('clear')
      await store.clear().catch(cleanupFailed)
    } finally {
      busy = false
    }
  }

  async function compact() {
    ensureIdle()
    busy = true
    try {
      const result = await session.compact(options.signal)
      if (result.changed) await persist('summary')
      return result.message
    } finally {
      busy = false
    }
  }

  return {
    send, clear, compact, context: () => session.context(),
    skillStatus: () => skills?.status(),
    saved: log && { id: log.id, interrupted: log.interrupted, count: session.messageCount },
    close: () => store.clear().catch(cleanupFailed),
  }
}

export async function runAsk(prompt: string, config: ModelConfig, options: AskOptions) {
  const chat = await createChat(config, options)
  try {
    return await chat.send(prompt)
  } finally {
    await chat.close()
  }
}
