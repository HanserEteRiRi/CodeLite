import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import type { OnlineFlags } from './cli.ts'
import { defineTool, type Tool } from './core/tools.ts'
import { callMcpTool, displayJson, formatMcpResult, McpCallError } from './mcp-call.ts'
import type { McpTool } from './mcp-discovery.ts'
import {
  connectMcp, getApprovedPrompt, isMcpError, type McpSession, readApprovedResource,
} from './mcp-connection.ts'
import { compileMcpSchema } from './mcp-schema.ts'
import { formatMcpStatus, type McpStatus } from './mcp-status.ts'
import { readMcpConfig } from './mcp-store.ts'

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
  session: McpSession, tool: McpTool, name: string, label: string, options: Options,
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
            return session.request(method, params)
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

type Source = { session: McpSession, label: string }
type Catalog = 'resources' | 'prompts'
type Lookup =
  | { server: string, kind: 'resources', uri: string }
  | { server: string, kind: 'prompts', name: string, args: unknown }

function parseLookup(kind: Catalog, input: Readonly<Record<string, unknown>>): Lookup | undefined {
  const { server, uri, name } = input
  if (typeof server !== 'string') return
  const keys = Object.keys(input)
  if (kind === 'resources') {
    if (keys.length === 2 && typeof uri === 'string') return { server, kind, uri }
    return
  }
  if (typeof name !== 'string' || keys.some(key => !['server', 'name', 'arguments'].includes(key))) return
  return { server, kind, name, args: Object.hasOwn(input, 'arguments') ? input.arguments : {} }
}

function catalogTools(kind: Catalog, sources: Map<string, Source>, options: Options): AgentMcpTool[] {
  const resources = kind === 'resources'
  const list = defineTool({
    name: resources ? 'list_mcp_resources' : 'list_mcp_prompts',
    description: resources
      ? '列出已连接服务的资源目录，返回服务名、资源 URI 和可用说明，不读取正文。'
      : '列出已连接服务的提示词模板名称、说明和参数定义，不获取模板正文。',
    compactable: true,
    parse: input => Object.keys(input).length === 0 ? {} : undefined,
    run() {
      const entries = Array.from(sources, ([server, { session }]) =>
        session[kind].map(item => ({ server, ...item }))).flat()
      return { status: 'success', output: displayJson(entries) }
    },
  })
  const fetchItem = defineTool({
    name: resources ? 'read_mcp_resource' : 'get_mcp_prompt',
    description: resources
      ? '按目录中原样的 server 和 uri 申请读取一份 MCP 资源，返回文本。'
      : '按用户需要选择目录里的 server 和 name，通过 arguments 传入字符串参数，申请获取提示词作为参考。',
    compactable: true,
    parse: input => parseLookup(kind, input),
    async run(lookup, signal) {
      const source = sources.get(lookup.server)
      if (!source) return { status: 'error', output: '该服务没有对应的可用目录。' }
      const { session, label } = source
      const approve = async (preview: string) => {
        options.display(label + '\n' + preview)
        const question = resources
          ? '允许读取这份资源并将文本发送给模型吗？'
          : '允许向服务发送以上参数，并将返回的模板文本发给模型吗？'
        const approved = await options.confirm(question, session.connection.signal)
        signal?.throwIfAborted()
        return approved
      }
      try {
        const output = lookup.kind === 'resources'
          ? await readApprovedResource(session, lookup.uri, approve)
          : await getApprovedPrompt(session, lookup.name, lookup.args, approve)
        if (output === undefined) {
          return { status: 'denied', output: resources ? '用户拒绝读取 MCP 资源。' : '用户拒绝获取 MCP 提示词。' }
        }
        return { status: 'success', output }
      } catch (error) {
        signal?.throwIfAborted()
        return { status: 'error', output: isMcpError(error) ? error.message : 'MCP 内容不可用。' }
      }
    },
  })
  const properties = resources ? { server: { type: 'string' }, uri: { type: 'string' } } : {
    server: { type: 'string' }, name: { type: 'string' },
    arguments: { type: 'object', additionalProperties: { type: 'string' } },
  }
  return [
    { ...list, inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { ...fetchItem, inputSchema: {
      type: 'object', properties, required: ['server', resources ? 'uri' : 'name'], additionalProperties: false,
    } },
  ]
}

export async function openAgentMcp(selections: Selection[], options: Options) {
  const tools: AgentMcpTool[] = []
  const names = new Set<string>()
  const sessions: McpSession[] = []
  const services: McpStatus[] = []
  const sources = { resources: new Map<string, Source>(), prompts: new Map<string, Source>() }
  let remaining = 128 * 1024

  async function close() {
    const results = await Promise.allSettled(sessions.map(({ connection }) => connection.close()))
    if (results.some(result => result.status === 'rejected')) options.display('无法确认所有 MCP 连接已关闭，请检查服务状态。')
  }

  async function attach(service: McpStatus) {
    const { name, project } = service
    const scope = project ? '项目' : '用户'
    const label = `${scope} MCP 服务 ${name}`
    const root = project ? process.cwd() : homedir()
    const { servers } = await readMcpConfig(root)
    const server = servers.find(item => item.name === name)
    if (!server) {
      service.state = '未找到'
      options.display(`${label} 未找到，已跳过。`)
      return
    }
    service.transport = server.transport
    const session = await connectMcp(server, root, scope, options.signal, 'agent', preview => {
      options.display(preview)
      return options.confirm(server.transport === 'http'
        ? '允许连接此地址、发送所列请求头，并将工具定义、资源和提示词目录提供给模型吗？正文另行确认。'
        : '服务将以当前用户权限运行。允许启动并将工具定义、资源和提示词目录提供给模型吗？正文另行确认。')
    })
    if (!session) {
      service.state = '已拒绝'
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
      if (session.resources.length) sources.resources.set(name, { session, label })
      if (session.prompts.length) sources.prompts.set(name, { session, label })
      if (tools.length === start && !session.resources.length && !session.prompts.length) {
        await session.connection.close()
        service.state = '已关闭'
        service.reason = '没有可用的工具、资源或模板'
      } else {
        sessions.push(session)
        service.state = '已连接'
        service.activity = session.activity
      }
    }
    if (session.resourcesFailed) options.display(`${label} 资源目录获取失败，已跳过资源。`)
    if (session.resources.length) options.display(`${label} 有 ${session.resources.length} 个可用资源。`)
    if (session.promptsFailed) options.display(`${label} 提示词目录获取失败，已跳过模板。`)
    if (session.prompts.length) options.display(`${label} 有 ${session.prompts.length} 个可用提示词模板。`)
    const count = tools.length - start
    service.counts = {
      tools: count, skipped: session.tools.length - count,
      resources: session.resources.length, prompts: session.prompts.length,
      resourcesFailed: session.resourcesFailed, promptsFailed: session.promptsFailed,
    }
    options.display(`${label} 已注册 ${count} 个工具，跳过 ${session.tools.length - count} 个。`)
  }

  try {
    for (const selection of selections) {
      options.signal.throwIfAborted()
      const service: McpStatus = { ...selection, state: '连接失败' }
      services.push(service)
      try {
        await attach(service)
      } catch (error) {
        options.signal.throwIfAborted()
        const reason = isMcpError(error) ? error.message : '请检查服务配置。'
        service.reason = reason
        options.display(`跳过 MCP 服务 ${selection.name}。${reason}`)
      }
    }
    for (const kind of ['resources', 'prompts'] as const) {
      if (sources[kind].size) tools.push(...catalogTools(kind, sources[kind], options))
    }
    return { tools, close, status: () => formatMcpStatus(services) }
  } catch (error) {
    await close()
    throw error
  }
}
