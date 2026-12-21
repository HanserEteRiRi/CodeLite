import { homedir } from 'node:os'
import { cliName } from './cli.ts'
import { ConfigStoreError, openConfigFile } from './config-store.ts'
import { confirmChange } from './confirm.ts'
import { DEFAULT_CONTEXT_WINDOW, MAX_OUTPUT_TOKENS } from './core/context.ts'
import { protectCredential, unprotectCredential } from './windows-credential.ts'

const defaultURL = 'https://api.anthropic.com'
const openFile = () => openConfigFile(homedir(), 'model.json', 64 * 1024)

interface Settings {
  model: string
  baseURL: string
  contextWindow: number
  autoCompact: boolean
}

interface Saved extends Settings {
  version: 1
  protectedCredential?: string
}

type Credential = { authToken: string } | { apiKey: string }
export type ModelConfig = Settings & Credential

class ConfigError extends Error {}

function safeMessage(error: unknown) {
  return error instanceof ConfigError || error instanceof ConfigStoreError ? error.message :
    '无法处理用户模型配置，请检查 ~/.code-lite/model.json 的格式、权限和大小（上限 64 KiB）。'
}

function normalizeURL(raw: string) {
  const url = URL.parse(raw)
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || url.username || url.password || /[?#]/.test(raw) ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new ConfigError('ANTHROPIC_BASE_URL 需要 HTTPS 服务地址，只有本机回环地址可使用 HTTP。')
  }
  const baseURL = url.href.replace(/\/+$/, '').replace(/\/v1$/, '')
  if (baseURL.endsWith('/') || baseURL.endsWith('/v1') || baseURL.length > 4096) {
    throw new ConfigError('请检查 ANTHROPIC_BASE_URL 的长度和末尾路径。')
  }
  return baseURL
}

function checkSettings(settings: Settings) {
  const { model, contextWindow } = settings
  if (model.length > 256 || /[\p{Cc}\p{Cf}\s]/u.test(model)) {
    throw new ConfigError('ANTHROPIC_MODEL 需要无空白或控制字符的模型 ID。')
  }
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= MAX_OUTPUT_TOKENS) {
    throw new ConfigError(`CODELITE_CONTEXT_WINDOW 必须是大于 ${MAX_OUTPUT_TOKENS} 的十进制安全整数。`)
  }
}

function parseSaved(bytes?: Buffer): Saved | undefined {
  if (!bytes) return
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
  const keys = ['version', 'model', 'baseURL', 'contextWindow', 'autoCompact', 'protectedCredential']
  const saved = data as Partial<Saved>
  if (Object.keys(data).some(key => !keys.includes(key)) || saved.version !== 1 ||
      typeof saved.model !== 'string' || !saved.model || typeof saved.baseURL !== 'string' ||
      normalizeURL(saved.baseURL) !== saved.baseURL || typeof saved.contextWindow !== 'number' ||
      typeof saved.autoCompact !== 'boolean' || (saved.protectedCredential !== undefined &&
      (typeof saved.protectedCredential !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(saved.protectedCredential)))) {
    throw new Error()
  }
  checkSettings(saved as Saved)
  return saved as Saved
}

function resolveSettings(env: NodeJS.ProcessEnv, saved?: Saved) {
  const model = env.ANTHROPIC_MODEL?.trim()
  const baseURL = env.ANTHROPIC_BASE_URL?.trim()
  const window = env.CODELITE_CONTEXT_WINDOW?.trim()
  const compact = env.CODELITE_AUTO_COMPACT?.trim()
  if (compact !== undefined && compact !== '0' && compact !== '1') {
    throw new ConfigError('CODELITE_AUTO_COMPACT 需要 0 或 1。')
  }
  const settings = {
    model: model || saved?.model || '',
    baseURL: baseURL ? normalizeURL(baseURL) : saved?.baseURL ?? defaultURL,
    contextWindow: window === undefined ? saved?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
      : /^\d+$/.test(window) ? Number(window) : NaN,
    autoCompact: compact === undefined ? saved?.autoCompact ?? false : compact === '1',
  }
  checkSettings(settings)
  const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim()
  const apiKey = env.ANTHROPIC_API_KEY?.trim()
  const credential: Credential | undefined = authToken ? { authToken } : apiKey ? { apiKey } : undefined
  const source = (fromEnv: boolean) => fromEnv ? '环境变量' : saved ? '用户配置' : '默认'
  const sources = {
    model: settings.model ? source(Boolean(model)) : '未设置',
    baseURL: source(Boolean(baseURL)),
    contextWindow: source(window !== undefined),
    autoCompact: source(compact !== undefined),
    credential: credential ? authToken ? '环境变量 ANTHROPIC_AUTH_TOKEN' : '环境变量 ANTHROPIC_API_KEY'
      : saved?.protectedCredential ? '用户配置（Windows 加密，未解密）' : '未设置',
  }
  // 进程提供的密钥不能被磁盘中的地址重定向。已保存的密钥只能用于原来的完整服务地址。
  let warning: string | undefined
  if ((credential || env.ANTHROPIC_CUSTOM_HEADERS?.trim()) && !baseURL && settings.baseURL !== defaultURL) {
    warning = '使用环境变量凭证访问自定义服务时，必须同时设置 ANTHROPIC_BASE_URL。'
  } else if (!credential && saved?.protectedCredential && settings.baseURL !== saved.baseURL) {
    warning = '服务地址已变化，不能复用已保存的凭证。请为新地址提供环境变量凭证。'
  }
  return { settings, sources, credential, warning }
}

function describe({ settings, sources, warning }: ReturnType<typeof resolveSettings>) {
  console.log(`模型  ${settings.model || '未设置'} · ${sources.model}`)
  console.log(`服务  ${new URL(settings.baseURL).origin} · ${sources.baseURL}`)
  console.log(`上下文窗口  ${settings.contextWindow} · ${sources.contextWindow}`)
  console.log(`自动摘要  ${settings.autoCompact ? '开启' : '关闭'} · ${sources.autoCompact}`)
  console.log(`凭证  ${sources.credential}`)
  if (warning) console.log(`启动将被阻止。${warning}`)
}

async function unlock(blob: string, baseURL: string): Promise<Credential> {
  try {
    const value = await unprotectCredential(blob, baseURL)
    if (value.startsWith('token:') && value.length > 6) return { authToken: value.slice(6) }
    if (value.startsWith('key:') && value.length > 4) return { apiKey: value.slice(4) }
  } catch {
    // 不把系统错误或解密内容返回给终端。
  }
  throw new ConfigError('无法为此地址解密已保存的 Windows 凭证，请核对账户和服务地址或重新保存。')
}

export async function modelConfig(env: NodeJS.ProcessEnv): Promise<ModelConfig | string> {
  try {
    const saved = parseSaved((await openFile()).original)
    const { settings, credential, warning } = resolveSettings(env, saved)
    if (warning) return warning
    const auth = credential ?? (saved?.protectedCredential && await unlock(saved.protectedCredential, settings.baseURL))
    if (!settings.model || !auth) {
      return `请设置 ANTHROPIC_MODEL 和 ANTHROPIC_API_KEY（或 ANTHROPIC_AUTH_TOKEN）。运行 ${cliName} config show 查看来源。离线体验请运行 ${cliName} demo。`
    }
    return { ...settings, ...auth }
  } catch (error) {
    return safeMessage(error)
  }
}

async function saveSettings(file: Awaited<ReturnType<typeof openFile>>, withCredential: boolean) {
  // 完整替换只使用当前进程的值，避免把旧服务的凭证带到新地址。
  const current = resolveSettings(process.env)
  const { settings, credential } = current
  if (!settings.model) throw new ConfigError('保存前请设置 ANTHROPIC_MODEL。')
  if (withCredential && process.platform !== 'win32') throw new ConfigError('仅 Windows 支持加密保存凭证。')
  if (withCredential && !credential) throw new ConfigError('请先设置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。')
  describe(current)
  const message = withCredential ? '将使用 Windows 当前账户加密保存凭证。' : '不保存凭证，已有的加密凭证也会移除。'
  console.log('仅使用当前环境变量和默认值，服务地址的路径会明文保存，请勿在路径中包含密钥。')
  if (!await confirmChange(`${message}确认替换用户模型配置？`)) return false
  const next: Saved = { version: 1, ...settings }
  if (withCredential && credential) {
    const value = 'authToken' in credential ? 'token:' + credential.authToken : 'key:' + credential.apiKey
    try {
      next.protectedCredential = await protectCredential(value, settings.baseURL)
    } catch {
      throw new ConfigError('Windows 凭证加密失败，未写入配置。')
    }
  }
  await file.save(next)
  return true
}

export async function runConfig([action = 'show', option]: string[]) {
  try {
    const file = await openFile()
    if (action === 'show') {
      describe(resolveSettings(process.env, parseSaved(file.original)))
      return 0
    }
    if (action === 'clear') {
      if (!file.original) {
        console.log('没有已保存的用户模型配置。')
        return 0
      }
      if (await confirmChange('确认清除 ~/.code-lite/model.json 中的模型配置和已保存的凭证？')) {
        await file.save(undefined)
        console.log('已清除用户模型配置，环境变量仍然有效。')
        return 0
      }
    } else if (await saveSettings(file, option === '--with-credential')) {
      console.log('已保存至 ~/.code-lite/model.json。下次启动 ask 或 chat 时生效。')
      return 0
    }
    console.log('已取消。')
    return 0
  } catch (error) {
    console.error(safeMessage(error))
    return 1
  }
}
