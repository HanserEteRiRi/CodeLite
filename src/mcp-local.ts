import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { confirmChange } from './confirm.ts'
import type { McpServer } from './mcp-config.ts'
import { DiscoveryError, discoverMcpTools } from './mcp-discovery.ts'
import { openStdio, StdioError } from './mcp-stdio.ts'
import { readMcpConfig } from './mcp-store.ts'
import { findExecutable } from './tools/executable.ts'

type LocalServer = Extract<McpServer, { transport: 'stdio' }>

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

function displayPath(path: string) {
  return JSON.stringify(path).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}

function fail(message: string) {
  console.error(message)
  return 1
}

export async function listLocalTools(server: LocalServer, root: string, scope: string) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  try {
    const executable = await programPath(server.command).catch(() => undefined)
    if (!executable) return fail('找不到可直接启动的程序，请使用 PATH 中的程序名或可执行文件的绝对路径。')
    const cwd = await realpath(process.cwd())
    const before = await stat(executable, { bigint: true })
    const directory = await stat(cwd, { bigint: true })
    if (!before.isFile()) return fail('MCP 服务程序不是普通文件。')
    console.log(`${scope} MCP 服务  ${server.name}  ·  stdio`)
    console.log('程序  ' + displayPath(executable))
    console.log('参数  ' + JSON.stringify(server.args))
    console.log('工作目录  ' + displayPath(cwd))
    console.log('额外环境变量  ' + JSON.stringify(server.env))
    if (!await confirmChange('服务将以当前用户权限运行。允许启动一次并获取工具列表吗？')) {
      console.log('已取消，未启动服务。')
      return 0
    }

    process.on('SIGINT', cancel)
    process.on('SIGTERM', cancel)
    const config = await readMcpConfig(root)
    const current = await stat(executable, { bigint: true })
    const actual = await stat(cwd, { bigint: true })
    if (!isDeepStrictEqual(config.servers.find(item => item.name === server.name), server) ||
        current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs ||
        directory.dev !== actual.dev || directory.ino !== actual.ino) {
      return fail('MCP 配置、程序或工作目录已变化，请重新确认。')
    }
    const environment = childEnvironment(server.env)
    if (!environment) return fail('MCP 服务引用了未设置或为空的环境变量，未启动服务。')
    const { env, privateValues } = environment
    const connection = openStdio({ executable, args: server.args, cwd, env, signal: controller.signal })
    try {
      const { protocolVersion, tools } = await discoverMcpTools(connection)
      console.log(`MCP 协议 ${protocolVersion}  ·  ${tools.length} 个工具`)
      for (const tool of tools) {
        const hide = privateValues.some(value => tool.name.includes(value))
        console.log('  ' + (hide ? '[工具名含环境变量值，已隐藏]' : tool.name))
      }
    } finally {
      await connection.close()
    }
    return controller.signal.aborted ? 130 : 0
  } catch (error) {
    if (controller.signal.aborted) return 130
    return fail(error instanceof DiscoveryError || error instanceof StdioError
      ? error.message : '无法启动或检查 MCP 服务，请核对配置、程序和访问权限。')
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}
