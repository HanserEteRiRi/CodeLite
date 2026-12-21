import { isDeepStrictEqual } from 'node:util'
import { openConfirmations } from './confirm.ts'
import { callMcpTool, displayJson, formatMcpResult, McpCallError, redactMcpOutput } from './mcp-call.ts'
import type { McpCommand, McpServer } from './mcp-config.ts'
import { DiscoveryError, discoverMcp, type DiscoveryMode } from './mcp-discovery.ts'
import { openHttp } from './mcp-http.ts'
import { McpHttpError } from './mcp-http-response.ts'
import { startLocal } from './mcp-local.ts'
import { getMcpPrompt, McpPromptError, validatePromptArguments } from './mcp-prompts.ts'
import { McpResourceError, readMcpResource } from './mcp-resources.ts'
import { StdioError } from './mcp-stdio.ts'
import { readMcpConfig } from './mcp-store.ts'

export function isMcpError(error: unknown): error is Error {
  return error instanceof McpPromptError || error instanceof McpResourceError || error instanceof McpCallError ||
    error instanceof McpHttpError || error instanceof StdioError || error instanceof DiscoveryError
}

function fail(message: string) {
  console.error(message)
  return 1
}

type ServiceCommand = Exclude<McpCommand, { action: 'list' | 'add' | 'remove' }>

const catalogs = {
  tools: 'tools', call: 'tools', resources: 'resources', read: 'resources', prompts: 'prompts', get: 'prompts',
} as const
const catalogLabels = { tools: '工具列表', resources: '资源目录', prompts: '提示词模板目录' }

const unavailable = '无法连接或检查 MCP 服务，请核对配置和访问权限。'

export interface McpActivity {
  signal: AbortSignal
  lastError?: string
}

type Approve = (preview: string) => Promise<boolean>

async function startHttp(
  server: Extract<McpServer, { transport: 'http' }>, root: string, scope: string, signal: AbortSignal, approve: Approve,
) {
  const url = new URL(server.url).href
  const preview = [
    `${scope} MCP 服务  ${server.name}  ·  HTTP`,
    '地址  ' + displayJson(url),
    '请求头  ' + displayJson(server.headers),
  ].join('\n')
  signal.throwIfAborted()
  if (!await approve(preview)) return

  const config = await readMcpConfig(root)
  if (!isDeepStrictEqual(config.servers.find(item => item.name === server.name), server)) {
    throw new McpHttpError('MCP 配置已变化，请重新确认。')
  }
  signal.throwIfAborted()
  const privateValues: string[] = []
  const headers = Object.fromEntries(Object.entries(server.headers).map(([key, ref]) => {
    const value = process.env[ref.slice(ref.indexOf('{') + 1, -1)]
    if (!value || !/^[ -~]+$/.test(value) || value.trim() !== value) {
      throw new McpHttpError('MCP 请求头引用的环境变量缺失、为空或格式无效，未连接服务。')
    }
    privateValues.push(value)
    return [key, ref.startsWith('Bearer ') ? 'Bearer ' + value : value]
  }))
  return { connection: openHttp({ url, headers, signal }), privateValues }
}

/** 发现完成后暂停计时，调用方负责在 finally 中关闭连接。 */
export async function connectMcp(
  server: McpServer, root: string, scope: string, signal: AbortSignal, mode: DiscoveryMode, approve: Approve,
) {
  try {
    const opened = server.transport === 'stdio'
      ? await startLocal(server, root, scope, signal, approve)
      : await startHttp(server, root, scope, signal, approve)
    if (!opened) return
    const { connection, privateValues } = opened
    try {
      const catalog = await discoverMcp(connection, mode)
      connection.signal.throwIfAborted()
      connection.setDeadline()
      if ('sessionId' in connection && typeof connection.sessionId === 'string') privateValues.push(connection.sessionId)
      function visible(item: unknown) {
        const metadata = displayJson(item)
        return !privateValues.some(value => metadata.includes(displayJson(value).slice(1, -1)))
      }
      const activity: McpActivity = { signal: connection.signal }
      async function request(method: string, params: Record<string, unknown>): Promise<unknown> {
        connection.setDeadline(30_000)
        try {
          const result = await connection.request(method, params)
          delete activity.lastError
          return result
        } catch (error) {
          activity.lastError = isMcpError(error) ? error.message : 'MCP 请求失败。'
          throw error
        } finally {
          if (!connection.signal.aborted) connection.setDeadline()
        }
      }
      return {
        ...catalog, connection, privateValues, activity, request,
        resources: catalog.resources.filter(visible), prompts: catalog.prompts.filter(visible),
      }
    } catch (error) {
      await connection.close()
      throw error
    }
  } catch (error) {
    if (isMcpError(error)) throw error
    throw new DiscoveryError(unavailable)
  }
}

export type McpSession = NonNullable<Awaited<ReturnType<typeof connectMcp>>>

export async function readApprovedResource(session: McpSession, uri: string, approve: Approve) {
  const { connection, resources, privateValues } = session
  const resource = resources.find(item => item.uri === uri)
  if (!resource) throw new McpResourceError('该 URI 不在本次服务的可用资源目录中。')
  connection.signal.throwIfAborted()
  if (!await approve(`资源  ${displayJson(resource.name)}\nURI  ${displayJson(uri)}`)) return
  connection.signal.throwIfAborted()
  const result = await readMcpResource(session, uri)
  return formatMcpResult(result, privateValues)
}

export async function getApprovedPrompt(session: McpSession, name: string, input: unknown, approve: Approve) {
  const { connection, prompts, privateValues } = session
  const prompt = prompts.find(item => item.name === name)
  if (!prompt) throw new McpPromptError('该模板不在本次服务的可用目录中。')
  const args = validatePromptArguments(prompt, input)
  const preview = displayJson(args)
  if (privateValues.some(value => preview.includes(displayJson(value).slice(1, -1)))) {
    throw new McpPromptError('模板参数包含敏感值，未展示或发送。')
  }
  connection.signal.throwIfAborted()
  if (!await approve(`提示词模板  ${displayJson(name)}\n发送参数  ${preview}`)) return
  connection.signal.throwIfAborted()
  const result = await getMcpPrompt(session, prompt, args)
  // 保留模板的角色顺序，所有内容仍属于同一条工具结果。
  const lines = result.messages.map(({ role, text }) => role + '  ' + displayJson(text))
  if (result.omitted) lines.push(`已省略 ${result.omitted} 个非文本内容块。`)
  return redactMcpOutput(lines.join('\n'), privateValues) || '模板没有返回文本。'
}

function printResult(output: string) {
  console.log(output.length > 32768 ? output.slice(0, 32768).toWellFormed() + '\n[结果过长，已截断]' : output)
}

export async function runMcpService(server: McpServer, root: string, scope: string, command: ServiceCommand) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const prompts = openConfirmations(cancel)
  let sent = false
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const mode = catalogs[command.action]
    const list = catalogLabels[mode]
    const session = await connectMcp(server, root, scope, controller.signal, mode, preview => {
      console.log(preview)
      const question = server.transport === 'http'
        ? `允许连接此地址并发送所列请求头以获取${list}吗？`
        : `服务将以当前用户权限运行。允许启动一次并获取${list}吗？`
      return prompts.ask(question, controller.signal)
    })
    if (!session) {
      console.log('已取消，未连接服务。')
      return 0
    }
    const { connection, tools, protocolVersion, privateValues } = session
    try {
      if (command.action === 'prompts') {
        console.log(`MCP 协议 ${protocolVersion}  ·  ${session.prompts.length} 个提示词模板`)
        for (const prompt of session.prompts) {
          const summary = [prompt.name, prompt.title, prompt.description].filter(Boolean).map(displayJson)
          console.log('  ' + summary.join('  '))
          for (const arg of prompt.arguments) {
            console.log('    ' + (arg.required ? '必填' : '可选') + '  ' + displayJson(arg.name) +
              (arg.description ? '  ' + displayJson(arg.description) : ''))
          }
        }
      } else if (command.action === 'get') {
        const output = await getApprovedPrompt(session, command.prompt, command.input, preview => {
          console.log(`${scope} MCP 服务  ${server.name}\n${preview}`)
          return prompts.ask('允许发送以上参数并在终端显示模板内容吗？', connection.signal)
        })
        if (output === undefined) console.log('已取消，未获取模板。')
        else printResult(output)
      } else if (command.action === 'resources') {
        console.log(`MCP 协议 ${protocolVersion}  ·  ${session.resources.length} 个资源`)
        for (const { name, uri } of session.resources) console.log('  ' + displayJson(name) + '  ' + displayJson(uri))
      } else if (command.action === 'read') {
        const output = await readApprovedResource(session, command.uri, preview => {
          console.log(`${scope} MCP 服务  ${server.name}\n${preview}`)
          return prompts.ask('允许读取这份资源并在终端显示吗？', connection.signal)
        })
        if (output === undefined) console.log('已取消，未读取资源。')
        else printResult(output)
      } else if (command.action === 'tools') {
        console.log(`MCP 协议 ${protocolVersion}  ·  ${tools.length} 个工具`)
        for (const tool of tools) {
          const hide = privateValues.some(value => tool.name.includes(value))
          console.log('  ' + (hide ? '[工具名含敏感值，已隐藏]' : tool.name))
        }
      } else {
        const result = await callMcpTool({
          tools, name: command.tool, input: command.input,
          async approve() {
            const preview = displayJson(command.input)
            if (privateValues.some(value => command.tool.includes(value) || preview.includes(displayJson(value).slice(1, -1)))) {
              throw new McpCallError('工具名或参数包含敏感值，未展示或发送。')
            }
            console.log(`\n${scope} MCP 服务  ${server.name}  ·  调用工具  ${command.tool}`)
            console.log('调用参数  ' + preview)
            return prompts.ask('允许用以上参数调用一次吗？', connection.signal)
          },
          request(method, params) {
            connection.signal.throwIfAborted()
            sent = true
            return session.request(method, params)
          },
        })
        if (result) printResult(formatMcpResult(result, privateValues))
        else console.log('已取消，未调用工具。')
      }
    } finally {
      await connection.close()
    }
    return controller.signal.aborted ? 130 : 0
  } catch (error) {
    if (sent) console.error('本次调用可能已产生更改，请先核对结果。CodeLite 不会自动重试。')
    if (controller.signal.aborted) return 130
    return fail(isMcpError(error) ? error.message : unavailable)
  } finally {
    prompts.close()
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}
