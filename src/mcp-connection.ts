import { isDeepStrictEqual } from 'node:util'
import { openConfirmations } from './confirm.ts'
import { callMcpTool, displayJson, formatMcpResult, McpCallError } from './mcp-call.ts'
import type { McpCommand, McpServer } from './mcp-config.ts'
import { DiscoveryError, discoverMcpTools } from './mcp-discovery.ts'
import { openHttp } from './mcp-http.ts'
import { McpHttpError } from './mcp-http-response.ts'
import { startLocal } from './mcp-local.ts'
import { type openStdio, StdioError } from './mcp-stdio.ts'
import { readMcpConfig } from './mcp-store.ts'

export function isMcpError(error: unknown): error is Error {
  return error instanceof McpCallError || error instanceof McpHttpError ||
    error instanceof StdioError || error instanceof DiscoveryError
}

function fail(message: string) {
  console.error(message)
  return 1
}

type ServiceCommand = Extract<McpCommand, { action: 'tools' | 'call' }>

const unavailable = '无法连接或检查 MCP 服务，请核对配置和访问权限。'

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
  server: McpServer, root: string, scope: string, signal: AbortSignal, approve: Approve,
) {
  try {
    const opened = server.transport === 'stdio'
      ? await startLocal(server, root, scope, signal, approve)
      : await startHttp(server, root, scope, signal, approve)
    if (!opened) return
    const { connection, privateValues } = opened
    try {
      const { protocolVersion, tools } = await discoverMcpTools(connection)
      connection.setDeadline()
      if ('sessionId' in connection && typeof connection.sessionId === 'string') privateValues.push(connection.sessionId)
      return { connection, tools, protocolVersion, privateValues }
    } catch (error) {
      await connection.close()
      throw error
    }
  } catch (error) {
    if (isMcpError(error)) throw error
    throw new DiscoveryError(unavailable)
  }
}

export async function requestMcpTool(
  connection: ReturnType<typeof openStdio | typeof openHttp>, method: string, params: Record<string, unknown>,
): Promise<unknown> {
  connection.setDeadline(30_000)
  try {
    return await connection.request(method, params)
  } finally {
    if (!connection.signal.aborted) connection.setDeadline()
  }
}

export async function runMcpService(server: McpServer, root: string, scope: string, command: ServiceCommand) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const prompts = openConfirmations(cancel)
  let sent = false
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const session = await connectMcp(server, root, scope, controller.signal, preview => {
      console.log(preview)
      const question = server.transport === 'http'
        ? '允许连接此地址并发送所列请求头以获取工具列表吗？'
        : '服务将以当前用户权限运行。允许启动一次并获取工具列表吗？'
      return prompts.ask(question, controller.signal)
    })
    if (!session) {
      console.log('已取消，未连接服务。')
      return 0
    }
    const { connection, tools, protocolVersion, privateValues } = session
    try {
      if (command.action === 'tools') {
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
            return requestMcpTool(connection, method, params)
          },
        })
        if (result) {
          const output = formatMcpResult(result, privateValues)
          console.log(output.length > 32768 ? output.slice(0, 32768).toWellFormed() + '\n[结果过长，已截断]' : output)
        } else console.log('已取消，未调用工具。')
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
