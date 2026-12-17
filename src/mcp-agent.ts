import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import type { OnlineFlags } from './cli.ts'
import { defineTool, type Tool } from './core/tools.ts'
import { callMcpTool, displayJson, formatMcpResult, McpCallError } from './mcp-call.ts'
import type { McpTool } from './mcp-discovery.ts'
import { connectMcp, isMcpError, requestMcpTool } from './mcp-connection.ts'
import { compileMcpSchema } from './mcp-schema.ts'
import { readMcpConfig } from './mcp-store.ts'

type Session = NonNullable<Awaited<ReturnType<typeof connectMcp>>>
type Selection = NonNullable<OnlineFlags['mcp']>[number]

export interface AgentMcpTool extends Tool {
  inputSchema: Record<string, unknown> & { type: 'object' }
}

interface Options {
  signal: AbortSignal
  display: (text: string) => void
  confirm: (question: string, signal?: AbortSignal) => Promise<boolean>
}

// 模型名只用于查表，不反向拆分。点号、过长名称和有歧义的分隔符使用稳定摘要。
export function modelToolName(server: string, tool: string) {
  const name = `mcp__${server}__${tool}`
  if (name.length <= 128 && !name.includes('.') && !server.includes('__') && !server.endsWith('_')) return name
  const suffix = createHash('sha256').update(JSON.stringify([server, tool])).digest('hex').slice(0, 16)
  return name.replaceAll('.', '_').slice(0, 110) + '__' + suffix
}

function bindTool(
  session: Session, tool: McpTool, name: string, label: string, options: Options,
): AgentMcpTool {
  const { connection, privateValues } = session
  const handler = defineTool({
    name, description: tool.description?.trim() || `调用 ${label} 的 ${tool.name}`,
    compactable: true,
    parse: input => input,
    async run(input, signal) {
      let sent = false
      try {
        connection.signal.throwIfAborted()
        const result = await callMcpTool({
          tools: [tool], name: tool.name, input,
          async approve() {
            const preview = displayJson(input)
            if (Buffer.byteLength(preview) > 32768) throw new McpCallError('MCP 工具参数过长，未执行。')
            if (privateValues.some(value => preview.includes(displayJson(value).slice(1, -1)))) {
              throw new McpCallError('参数含敏感值，未执行。')
            }
            options.display(`${label}  ·  工具 ${tool.name}\n调用参数  ${preview}`)
            return options.confirm('允许本次调用并将结果发送给模型吗？', connection.signal)
          },
          request(method, params) {
            signal?.throwIfAborted()
            connection.signal.throwIfAborted()
            sent = true
            return requestMcpTool(connection, method, params)
          },
        })
        if (!result) return { status: 'denied', output: '用户拒绝调用 MCP 工具' }
        return { status: 'success', output: formatMcpResult(result, privateValues) }
      } catch (error) {
        signal?.throwIfAborted()
        const reason = isMcpError(error) ? error.message : 'MCP 工具不可用。'
        return { status: 'error', output: sent ? reason + ' 操作可能已生效，请先核对，不要自动重试。' : reason }
      }
    },
  })
  return { ...handler, inputSchema: { ...tool.inputSchema, type: 'object' } }
}

export async function openAgentMcp(selections: Selection[], options: Options) {
  const tools: AgentMcpTool[] = []
  const names = new Set<string>()
  const sessions: Session[] = []
  let remaining = 128 * 1024

  async function close() {
    const results = await Promise.allSettled(sessions.map(({ connection }) => connection.close()))
    if (results.some(result => result.status === 'rejected')) options.display('无法确认所有 MCP 连接已关闭，请检查服务状态。')
  }

  async function attach({ name, project }: Selection) {
    const scope = project ? '项目' : '用户'
    const label = `${scope} MCP 服务 ${name}`
    const root = project ? process.cwd() : homedir()
    const { servers } = await readMcpConfig(root)
    const server = servers.find(item => item.name === name)
    if (!server) {
      options.display(`${label} 未找到，已跳过。`)
      return
    }
    const session = await connectMcp(server, root, scope, options.signal, preview => {
      options.display(preview)
      return options.confirm(server.transport === 'http'
        ? '允许连接此地址、发送所列请求头，并将工具名称、描述和参数定义发送给模型吗？'
        : '服务将以当前用户权限运行。允许启动并将工具名称、描述和参数定义发送给模型吗？')
    })
    if (!session) {
      options.display(`已跳过 ${label}。`)
      return
    }
    const start = tools.length
    try {
      for (const tool of session.tools) {
        // 生成别名时点号可能被替换，审批界面仍会显示原名。
        if (session.privateValues.some(value => tool.name.includes(value))) continue
        const alias = modelToolName(name, tool.name)
        if (names.has(alias)) continue
        try {
          compileMcpSchema(tool.inputSchema)
          if (tool.outputSchema) compileMcpSchema(tool.outputSchema)
        } catch {
          continue
        }
        const bound = bindTool(session, tool, alias, label, options)
        const definition = displayJson([alias, bound.description, bound.inputSchema])
        const bytes = Buffer.byteLength(definition)
        if (bytes > remaining || session.privateValues.some(value => definition.includes(displayJson(value).slice(1, -1)))) continue
        remaining -= bytes
        tools.push(bound)
        names.add(alias)
      }
    } finally {
      if (tools.length === start) await session.connection.close()
      else sessions.push(session)
    }
    const count = tools.length - start
    options.display(`${label} 已注册 ${count} 个工具，跳过 ${session.tools.length - count} 个。`)
  }

  try {
    for (const selection of selections) {
      options.signal.throwIfAborted()
      try {
        await attach(selection)
      } catch (error) {
        options.signal.throwIfAborted()
        const reason = isMcpError(error) ? error.message : '请检查服务配置。'
        options.display(`跳过 MCP 服务 ${selection.name}。${reason}`)
      }
    }
    return { tools, close }
  } catch (error) {
    await close()
    throw error
  }
}
