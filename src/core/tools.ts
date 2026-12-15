import type { ToolExecutor } from './agent.ts'
import type { ToolPermissions } from './approval.ts'
import type { ToolCall, ToolResult } from './turn.ts'

type ToolReply = ToolResult | { question: string }
type ToolHandler<T> = (
  input: T,
  signal: AbortSignal | undefined,
  permissions: ToolPermissions,
) => ToolReply | Promise<ToolReply>

// 未经 Agent 直接调用时没有审批上下文。
const noPermissions: ToolPermissions = {
  applyEdit: () => Promise.resolve({ status: 'denied', output: '未提供编辑审批' }),
  approveCommand: () => Promise.resolve(false),
}

interface ToolInfo {
  readonly name: string
  readonly description: string
  /** 只影响模型看到的旧成功结果，默认保留正文。 */
  readonly compactable?: boolean
}

export interface Tool extends ToolInfo {
  readonly execute: (
    input: ToolCall['input'],
    signal?: AbortSignal,
    permissions?: ToolPermissions,
  ) => ToolReply | Promise<ToolReply>
}

interface ToolDefinition<T> extends ToolInfo {
  parse: (input: ToolCall['input']) => T | undefined
  run: ToolHandler<T>
}

/** 每个工具在闭包内保留自己的参数类型，注册表只接触统一的调用接口。 */
export function defineTool<T>({ name, description, compactable = false, parse, run }: ToolDefinition<T>): Tool {
  return {
    name,
    description,
    compactable,
    execute(input, signal, permissions = noPermissions) {
      let parsed: T | undefined
      try {
        parsed = parse(input)
      } catch {
        parsed = undefined
      }
      signal?.throwIfAborted()
      if (parsed === undefined) return { status: 'error', output: '工具参数无效' }
      return run(parsed, signal, permissions)
    },
  }
}

export function createToolRegistry(tools: readonly Tool[]) {
  const handlers = new Map<string, Tool['execute']>()
  const catalog = tools.map(({ name, description, execute }) => {
    if (!name || name !== name.trim()) throw new Error('工具名称不能为空或含有首尾空白')
    if (!description.trim()) throw new Error('工具描述不能为空')
    if (handlers.has(name)) throw new Error(`重复的工具名称 ${name}`)
    handlers.set(name, execute)
    return Object.freeze({ name, description })
  })

  const executeTool: ToolExecutor = async (call, signal, permissions) => {
    signal?.throwIfAborted()
    const execute = handlers.get(call.name)
    if (!execute) return { status: 'error', output: '未知工具' }
    try {
      return await execute(call.input, signal, permissions)
    } catch {
      signal?.throwIfAborted()
      return { status: 'error', output: '工具执行失败' }
    }
  }

  // 压缩策略是本地元数据，不随工具参数规范发给模型。
  const compactableTools = new Set(tools.filter(tool => tool.compactable).map(tool => tool.name))
  return { catalog: Object.freeze(catalog), executeTool, compactableTools }
}
