import { createInterface } from 'node:readline'
import { deleteSession, listSessions, readSessionTranscript, renameSession } from './session-store.ts'

type Entry = Awaited<ReturnType<typeof listSessions>>['sessions'][number]

function formatSession(entry: Entry) {
  const time = new Date(entry.updatedAt).toLocaleString('zh-CN', { hour12: false })
  return `${time}  ${entry.id}  ${entry.interrupted ? '[未完成] ' : ''}${entry.title}`
}

async function catalog() {
  const { sessions, skipped } = await listSessions({ workspace: process.cwd() })
  if (skipped) console.error(`跳过 ${skipped} 份无法读取或校验的会话日志。`)
  return sessions
}

export async function resolveTitle(title: string) {
  try {
    const matches = (await catalog()).filter(entry => entry.title === title.trim())
    if (matches.length === 1) return matches[0]!.id
    console.error(matches.length ? '有多个同名会话，请用 chat --resume <ID> 指定。' : '未找到此标题，请运行 sessions 查看当前工作区的会话。')
  } catch {
    console.error('无法读取本机会话目录，请检查访问权限。')
  }
}

async function confirmDelete(entry: Entry) {
  console.log(formatSession(entry))
  const lines = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 })
  lines.on('SIGINT', () => lines.close())
  try {
    process.stdout.write('永久删除这份本机日志及标题？其他分支和工作区文件不受影响。 [y/N] ')
    for await (const line of lines) return /^(y|yes)$/i.test(line.trim())
    return false
  } finally {
    lines.close()
  }
}

export async function runSessions(action = 'list', id?: string, title?: string) {
  const options = { workspace: process.cwd() }
  try {
    if (action === 'show' && id) {
      const transcript = await readSessionTranscript(options, id)
      console.log(`会话转录  ${id}  ·  只读\n\n${transcript}`)
      return 0
    }
    if (action === 'rename' && id && title) {
      await renameSession(options, id, title)
      console.log('已重命名。')
      return 0
    }
    const sessions = await catalog()
    if (action === 'list') {
      if (!sessions.length) console.log('当前工作区暂无可用会话。使用 chat --save 保存对话。')
      else {
        console.log('更新时间  ·  会话 ID  ·  标题')
        for (const entry of sessions) console.log(formatSession(entry))
        console.log('用 sessions show <ID> 查看记录。用 chat --resume-title "标题" 继续，同名时用 chat --resume <ID>。')
      }
      return 0
    }
    const entry = sessions.find(item => item.id === id)
    if (action !== 'delete' || !entry) {
      console.error('未找到会话，请运行 sessions 核对当前工作区的完整 ID。')
      return 1
    }
    if (!await confirmDelete(entry)) {
      console.log('已取消删除。')
      return 0
    }
    await deleteSession(options, entry.id, entry)
    console.log('已删除这份本机会话。')
    return 0
  } catch {
    if (action === 'show') {
      console.error('无法查看会话，请核对当前工作区、完整 ID 和日志完整性。')
      return 1
    }
    const reason = action === 'rename' ? '请核对完整 ID，标题须为 1 至 60 个字符且不能含控制字符。'
      : '请检查文件权限或会话是否已变化。'
    console.error('会话管理失败。' + reason)
    return 1
  }
}
