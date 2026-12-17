import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { displayJson } from './mcp-call.ts'
import type { McpServer } from './mcp-config.ts'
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

export async function startLocal(
  server: LocalServer, root: string, scope: string, signal: AbortSignal,
  approve: (preview: string) => Promise<boolean>,
) {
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
  return { connection, privateValues }
}
