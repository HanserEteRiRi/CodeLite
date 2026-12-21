import { openConfigFile } from './config-store.ts'
import { parseMcpConfig, type McpServer } from './mcp-config.ts'

export { ConfigStoreError as McpStoreError } from './config-store.ts'

export async function readMcpConfig(root: string) {
  const file = await openConfigFile(root, 'mcp.json', 256 * 1024)
  const servers = file.original
    ? parseMcpConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.original)))
    : []
  if (!servers) throw new Error()

  async function save(next: McpServer[]) {
    const validated = parseMcpConfig({ version: 1, servers: next })
    if (!validated) throw new Error()
    await file.save({ version: 1, servers: validated })
  }
  return { servers, save }
}
