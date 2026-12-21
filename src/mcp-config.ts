import { validPromptName } from './mcp-prompts.ts'
import { validResourceUri } from './mcp-resources.ts'

type Mapping = Record<string, string>
export type McpServer =
  | { name: string, transport: 'stdio', command: string, args: string[], env: Mapping }
  | { name: string, transport: 'http', url: string, headers: Mapping }

export type McpCommand =
  | { action: 'list', project: boolean }
  | { action: 'add', project: boolean, server: McpServer }
  | { action: 'remove', project: boolean, name: string }
  | { action: 'tools', project: boolean, name: string }
  | { action: 'prompts', project: boolean, name: string }
  | { action: 'get', project: boolean, name: string, prompt: string, input: Record<string, unknown> }
  | { action: 'resources', project: boolean, name: string }
  | { action: 'read', project: boolean, name: string, uri: string }
  | { action: 'call', project: boolean, name: string, tool: string, input: Record<string, unknown> }

export const mcpToolName = /^[A-Za-z0-9_.-]{1,128}$/
export const serverNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const envName = /^[A-Za-z_][A-Za-z_0-9]*$/
const headerName = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const reservedHeaders = new Set([
  'host', 'connection', 'transfer-encoding', 'content-length', 'content-type', 'accept', 'upgrade', 'te', 'trailer',
  'mcp-session-id', 'mcp-protocol-version',
])

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeText(value: unknown): value is string {
  return typeof value === 'string' && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)
}

export function validMcpUrl(value: unknown) {
  if (!safeText(value) || !/^https?:\/\/[^/?#@\\]+(?:\/[^?#\\]*)?$/i.test(value) || /\s/u.test(value)) return false
  const url = URL.parse(value)
  return !!url && (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
}

// 映射只保留变量引用。管理命令不读取或展开进程中的实际值。
function validMapping(value: unknown, header: boolean) {
  if (!record(value)) return false
  const names = new Set<string>()
  for (const [key, ref] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (names.has(lower) || typeof ref !== 'string') return false
    if (header) {
      if (!headerName.test(key) || reservedHeaders.has(lower) || !/^(?:Bearer )?\$\{[A-Za-z_][A-Za-z_0-9]*\}$/.test(ref)) return false
    } else if (!envName.test(key) || !/^\$\{[A-Za-z_][A-Za-z_0-9]*\}$/.test(ref)) return false
    names.add(lower)
  }
  return true
}

function isServer(value: unknown): value is McpServer {
  if (!record(value) || typeof value.name !== 'string' || !serverNamePattern.test(value.name)) return false
  if (value.transport === 'http') {
    return Object.keys(value).length === 4 && validMcpUrl(value.url) && validMapping(value.headers, true)
  }
  return value.transport === 'stdio' && Object.keys(value).length === 5 &&
    safeText(value.command) && !!value.command.trim() && Array.isArray(value.args) &&
    value.args.every(safeText) && validMapping(value.env, false)
}

export function parseMcpConfig(value: unknown): McpServer[] | undefined {
  if (!record(value) || value.version !== 1 || Object.keys(value).length !== 2 ||
      !Array.isArray(value.servers) || !value.servers.every(isServer)) return
  const names = new Set(value.servers.map(server => server.name))
  if (names.size === value.servers.length) return value.servers
}

export function parseMcpCommand([action = 'list', ...args]: string[]): McpCommand | undefined {
  if (action === '--project' && !args.length) return { action: 'list', project: true }
  if (action === 'list') {
    if (!args.length) return { action, project: false }
    if (args.length === 1 && args[0] === '--project') return { action, project: true }
    return
  }
  const name = args.shift()
  if (!name || !serverNamePattern.test(name)) return
  if (action === 'call' || action === 'get') {
    const project = args.at(-1) === '--project'
    if (project) args.pop()
    const [target, json = '{}'] = args
    if (!target || target === '--project' || args.length > 2 || Buffer.byteLength(json) > 32768) return
    if (action === 'call' ? !mcpToolName.test(target) : !validPromptName(target)) return
    try {
      const input: unknown = JSON.parse(json, (_key, value: unknown) => {
        if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
          throw new Error()
        }
        return value
      })
      if (!record(input)) return
      if (action === 'call') return { action, project, name, tool: target, input }
      if (Object.values(input).every(value => typeof value === 'string')) {
        return { action, project, name, prompt: target, input }
      }
    } catch {
      return
    }
    return
  }
  if (action === 'read') {
    const [uri, flag] = args
    if (!validResourceUri(uri) || args.length > 2 || (flag !== undefined && flag !== '--project')) return
    return { action, name, uri, project: flag === '--project' }
  }
  if (action === 'remove' || action === 'tools' || action === 'resources' || action === 'prompts') {
    if (!args.length || (args.length === 1 && args[0] === '--project')) {
      return { action, name, project: !!args.length }
    }
    return
  }
  if (action !== 'add') return

  let project = false
  let protocol: string | undefined
  let url: string | undefined
  const headers = new Map<string, string>()
  const env = new Map<string, string>()
  let server: McpServer | undefined
  while (args.length) {
    const flag = args.shift()
    if (flag === '--') {
      const command = args.shift()
      if (!command || url !== undefined || headers.size) return
      server = { name, transport: 'stdio', command, args, env: Object.fromEntries(env) }
      break
    }
    if (flag === '--project' && !project) {
      project = true
      continue
    }
    const value = args.shift()
    if (!value) return
    if (flag === '--protocol' && protocol === undefined) protocol = value
    else if (flag === '--url' && url === undefined) url = value
    else if (flag === '--header' || flag === '--env') {
      const map = flag === '--env' ? env : headers
      const separator = value.indexOf('=')
      const key = value.slice(0, separator)
      if (separator < 1 || map.has(key)) return
      map.set(key, value.slice(separator + 1))
    } else return
  }
  if (url !== undefined && !env.size) server = { name, transport: 'http', url, headers: Object.fromEntries(headers) }
  if (!isServer(server) || (protocol !== undefined && protocol !== server.transport)) return
  return { action, project, server }
}
