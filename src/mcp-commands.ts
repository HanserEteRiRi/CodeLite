import { homedir } from 'node:os'
import { confirmChange } from './confirm.ts'
import type { McpCommand, McpServer } from './mcp-config.ts'
import { McpStoreError, readMcpConfig } from './mcp-store.ts'

function describe(server: McpServer) {
  const detail = server.transport === 'stdio'
    ? `${server.args.length} 个参数，${Object.keys(server.env).length} 个环境变量`
    : `${Object.keys(server.headers).length} 个请求头`
  return `${server.name}  ·  ${server.transport}  ·  ${detail}`
}

export async function runMcp(command: McpCommand) {
  const scope = command.project ? '项目' : '用户'
  try {
    const root = command.project ? process.cwd() : homedir()
    const { servers, save } = await readMcpConfig(root)
    if (command.action === 'list') {
      console.log(`${scope} MCP 配置  ·  ${servers.length} 项（仅查看，未连接）`)
      for (const server of servers) console.log(describe(server))
      return 0
    }

    const adding = command.action === 'add'
    const name = adding ? command.server.name : command.name
    const existing = servers.find(server => server.name === name)
    if (adding && existing) {
      console.error(`${scope}范围已存在同名 MCP 服务，未覆盖。`)
      return 1
    }
    const target = adding ? command.server : existing
    if (!target) {
      console.error(`${scope}范围未找到该 MCP 服务，请核对名称和 --project 选项。`)
      return 1
    }
    if (command.action === 'tools' || command.action === 'call') {
      if (target.transport !== 'stdio') {
        console.error('当前仅支持本地 stdio 工具，未连接 HTTP 服务。')
        return 1
      }
      const { runLocalMcp } = await import('./mcp-local.ts')
      return await runLocalMcp(target, root, scope, command)
    }
    console.log(`${scope} MCP 配置  ·  ${describe(target)}`)
    if (!await confirmChange(adding ? '仅保存这项配置，不启动或连接服务。确认添加？' : '仅删除这项配置。确认删除？')) {
      console.log('已取消。')
      return 0
    }
    await save(adding ? [...servers, target] : servers.filter(server => server.name !== name))
    console.log(adding ? '已保存 MCP 配置。' : '已删除 MCP 配置。')
    return 0
  } catch (error) {
    console.error(error instanceof McpStoreError ? error.message :
      `无法处理${scope} MCP 配置，请检查 .code-lite/mcp.json 的格式、权限和大小（上限 256 KiB）。`)
    return 1
  }
}
