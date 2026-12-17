import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { openConfirmations } from './confirm.ts'
import { callMcpTool, McpCallError } from './mcp-call.ts'
import type { McpCommand, McpServer } from './mcp-config.ts'
import { DiscoveryError, discoverMcpTools } from './mcp-discovery.ts'
import { openStdio, StdioError } from './mcp-stdio.ts'
import { readMcpConfig } from './mcp-store.ts'
import { findExecutable } from './tools/executable.ts'

export type LocalServer = Extract<McpServer, { transport: 'stdio' }>

async function programPath(command: string) {
  if (!isAbsolute(command)) return findExecutable(command)
  const path = await realpath(command)
  if (process.platform === 'win32' && !/\.exe$/i.test(path)) return
  await access(path, constants.X_OK)
  return path
}

function childEnvironment(mapping: LocalServer['env']) {
  const env: NodeJS.ProcessEnv = Object.create(null) as NodeJS.ProcessEnv
  const privateValues = new Set<string>()
  for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG']) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  for (const [key, ref] of Object.entries(mapping)) {
    const value = process.env[ref.slice(2, -1)]
    if (!value) return
    privateValues.add(value)
    if (process.platform === 'win32') {
      const inherited = Object.keys(env).find(name => name.toLowerCase() === key.toLowerCase())
      if (inherited) delete env[inherited]
    }
    env[key] = value
  }
  return { env, privateValues: [...privateValues] }
}

export function displayJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

export function formatMcpResult(result: NonNullable<Awaited<ReturnType<typeof callMcpTool>>>, privateValues: string[]): string {
  const lines = result.text.map(text => '文本  ' + displayJson(text))
  if (result.structured) lines.push('结构化结果  ' + displayJson(result.structured))
  if (result.omitted) lines.push(`已省略 ${result.omitted} 个非文本内容块。`)
  let output = lines.join('\n')
  // 先隐藏映射值，再截断，避免在预览边界暴露一部分内容。
  for (const value of privateValues) output = output.replaceAll(displayJson(value).slice(1, -1), '…')
  return output || '工具执行成功，无返回内容。'
}

function fail(message: string) {
  console.error(message)
  return 1
}

type LocalCommand = Extract<McpCommand, { action: 'tools' | 'call' }>

const unavailable = '无法启动或检查 MCP 服务，请核对配置、程序和访问权限。'

/** 发现完成后暂停计时，调用方负责在 finally 中关闭连接。 */
export async function connectLocalMcp(
  server: LocalServer, root: string, scope: string, signal: AbortSignal,
  approve: (preview: string) => Promise<boolean>,
) {
  try {
    const executable = await programPath(server.command).catch(() => undefined)
    if (!executable) throw new StdioError('找不到可直接启动的程序，请使用 PATH 中的程序名或可执行文件的绝对路径。')
    const cwd = await realpath(process.cwd())
    const before = await stat(executable, { bigint: true })
    const directory = await stat(cwd, { bigint: true })
    if (!before.isFile()) throw new StdioError('MCP 服务程序不是普通文件。')
    const preview = [
      `${scope} MCP 服务  ${server.name}  ·  stdio`,
      '程序  ' + displayJson(executable),
      '参数  ' + displayJson(server.args),
      '工作目录  ' + displayJson(cwd),
      '额外环境变量  ' + displayJson(server.env),
    ].join('\n')
    signal.throwIfAborted()
    if (!await approve(preview)) return

    const config = await readMcpConfig(root)
    const current = await stat(executable, { bigint: true })
    const actual = await stat(cwd, { bigint: true })
    if (!isDeepStrictEqual(config.servers.find(item => item.name === server.name), server) ||
        current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs ||
        directory.dev !== actual.dev || directory.ino !== actual.ino) {
      throw new StdioError('MCP 配置、程序或工作目录已变化，请重新确认。')
    }
    const environment = childEnvironment(server.env)
    if (!environment) throw new StdioError('MCP 服务引用了未设置或为空的环境变量，未启动服务。')
    const { env, privateValues } = environment
    const connection = openStdio({ executable, args: server.args, cwd, env, signal })
    try {
      const { protocolVersion, tools } = await discoverMcpTools(connection)
      connection.setDeadline()
      return { connection, tools, protocolVersion, privateValues }
    } catch (error) {
      await connection.close()
      throw error
    }
  } catch (error) {
    if (error instanceof StdioError || error instanceof DiscoveryError) throw error
    throw new StdioError(unavailable)
  }
}

export async function requestLocalTool(
  connection: ReturnType<typeof openStdio>, method: string, params: Record<string, unknown>,
): Promise<unknown> {
  connection.setDeadline(30_000)
  try {
    return await connection.request(method, params)
  } finally {
    if (!connection.signal.aborted) connection.setDeadline()
  }
}

export async function runLocalMcp(server: LocalServer, root: string, scope: string, command: LocalCommand) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const prompts = openConfirmations(cancel)
  let sent = false
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const session = await connectLocalMcp(server, root, scope, controller.signal, preview => {
      console.log(preview)
      return prompts.ask('服务将以当前用户权限运行。允许启动一次并获取工具列表吗？', controller.signal)
    })
    if (!session) {
      console.log('已取消，未启动服务。')
      return 0
    }
    const { connection, tools, protocolVersion, privateValues } = session
    try {
      if (command.action === 'tools') {
        console.log(`MCP 协议 ${protocolVersion}  ·  ${tools.length} 个工具`)
        for (const tool of tools) {
          const hide = privateValues.some(value => tool.name.includes(value))
          console.log('  ' + (hide ? '[工具名含环境变量值，已隐藏]' : tool.name))
        }
      } else {
        const result = await callMcpTool({
          tools, name: command.tool, input: command.input,
          async approve() {
            const preview = displayJson(command.input)
            if (privateValues.some(value => command.tool.includes(value) || preview.includes(displayJson(value).slice(1, -1)))) {
              throw new McpCallError('工具名或参数包含映射的环境变量值，未展示或发送。')
            }
            console.log(`\n${scope} MCP 服务  ${server.name}  ·  调用工具  ${command.tool}`)
            console.log('调用参数  ' + preview)
            return prompts.ask('允许用以上参数调用一次吗？', connection.signal)
          },
          request(method, params) {
            connection.signal.throwIfAborted()
            sent = true
            return requestLocalTool(connection, method, params)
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
    return fail(error instanceof DiscoveryError || error instanceof StdioError || error instanceof McpCallError
      ? error.message : unavailable)
  } finally {
    prompts.close()
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}
