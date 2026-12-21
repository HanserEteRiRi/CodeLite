import type { McpServer } from './mcp-config.ts'
import { isMcpError, type McpActivity } from './mcp-connection.ts'

// 只记录选择、注册统计和连接状态，不保存服务配置、完整目录或调用内容。
export interface McpStatus {
  name: string
  project: boolean
  transport?: McpServer['transport']
  state: '未找到' | '已拒绝' | '连接失败' | '已关闭' | '已连接'
  reason?: string
  counts?: {
    tools: number, resources: number, prompts: number, skipped: number,
    resourcesFailed: boolean, promptsFailed: boolean,
  }
  activity?: McpActivity
}

export function formatMcpStatus(services: readonly McpStatus[]) {
  if (!services.length) return '本次对话未选择 MCP 服务。启动 chat 时可用 --mcp 名称 或 --project-mcp 名称。'
  let connected = 0
  const rows = services.map(service => {
    const { project, name, transport, counts, activity } = service
    const state = activity?.signal.aborted ? '已断开' : service.state
    if (state === '已连接') connected++
    const parts = [`${project ? '项目' : '用户'} ${name}`]
    if (transport) parts.push(transport)
    parts.push(state)
    if (counts) {
      parts.push(`工具 ${counts.tools}`, `资源 ${counts.resources}`, `模板 ${counts.prompts}`)
      if (counts.skipped) parts.push(`跳过 ${counts.skipped} 个工具`)
      if (counts.resourcesFailed) parts.push('资源目录获取失败')
      if (counts.promptsFailed) parts.push('提示词目录获取失败')
    }
    if (service.reason) parts.push(service.reason)
    if (activity?.signal.aborted) {
      const reason: unknown = activity.signal.reason
      if (isMcpError(reason)) parts.push(reason.message)
    } else if (activity?.lastError) parts.push('最近请求失败  ' + activity.lastError)
    return '  ' + parts.join(' · ')
  })
  return [`MCP 服务 · 已连接 ${connected}/${services.length} · 本次对话记录，未探测远端`, ...rows].join('\n')
}
