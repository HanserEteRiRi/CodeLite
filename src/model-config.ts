import { homedir } from 'node:os'
import { cliName } from './cli.ts'
import { ConfigStoreError, openConfigFile } from './config-store.ts'
import { confirmChange } from './confirm.ts'
import { DEFAULT_CONTEXT_WINDOW } from './core/context.ts'
import { selectProvider, type ModelProvider } from './model-provider.ts'
import {
  checkModel, ConfigError, defaultURL, normalizeURL, parseCompact, parseSaved, parseWindow,
  type Credential, type Saved, type Settings,
} from './model-settings.ts'
import { collectSetup, type SavePlan } from './model-setup.ts'
import { openSetupInput } from './setup-input.ts'
import { protectCredential, unprotectCredential } from './windows-credential.ts'

const openFile = () => openConfigFile(homedir(), 'model.json', 64 * 1024)

export type ModelConfig = Settings & Credential & { provider: ModelProvider }

function safeMessage(error: unknown) {
  return error instanceof ConfigError || error instanceof ConfigStoreError ? error.message :
    '无法处理用户模型配置，请检查 ~/.code-lite/model.json 的格式、权限和大小（上限 64 KiB）。'
}

function resolveSettings(env: NodeJS.ProcessEnv, saved?: Saved) {
  const provider = selectProvider(env)
  const model = env.ANTHROPIC_MODEL?.trim()
  const baseURL = env.ANTHROPIC_BASE_URL?.trim()
  const window = env.CODELITE_CONTEXT_WINDOW?.trim()
  const compact = env.CODELITE_AUTO_COMPACT?.trim()
  const settings = {
    model: model ? checkModel(model) : saved?.model ?? '',
    baseURL: baseURL ? normalizeURL(baseURL) : saved?.baseURL ?? defaultURL,
    contextWindow: window === undefined ? saved?.contextWindow ?? DEFAULT_CONTEXT_WINDOW : parseWindow(window),
    autoCompact: compact === undefined ? saved?.autoCompact ?? false : parseCompact(compact),
  }
  const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim()
  const apiKey = env.ANTHROPIC_API_KEY?.trim()
  const credential: Credential | undefined = authToken ? { authToken } : apiKey ? { apiKey } : undefined
  const source = (fromEnv: boolean) => fromEnv ? '环境变量' : saved ? '用户配置' : '默认'
  const sources = {
    provider: env.CODELITE_PROVIDER?.trim() ? '环境变量' : '默认',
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
  return { provider, settings, sources, credential, warning }
}

function describe({ provider, settings, sources, warning }: ReturnType<typeof resolveSettings>) {
  console.log(`模型协议  ${provider.label} · ${sources.provider}`)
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
    const { provider, settings, credential, warning } = resolveSettings(env, saved)
    if (warning) return warning
    const auth = credential ?? (saved?.protectedCredential && await unlock(saved.protectedCredential, settings.baseURL))
    if (!settings.model || !auth) {
      return `请设置 ANTHROPIC_MODEL 和 ANTHROPIC_API_KEY（或 ANTHROPIC_AUTH_TOKEN）。运行 ${cliName} config setup 进行配置，或用 ${cliName} config show 查看来源。离线体验请运行 ${cliName} demo。`
    }
    return { provider, ...settings, ...auth }
  } catch (error) {
    return safeMessage(error)
  }
}

async function prepareFromEnv(withCredential: boolean): Promise<SavePlan | undefined> {
  // 完整替换只使用当前进程的值，避免把旧服务的凭证带到新地址。
  const current = resolveSettings(process.env)
  const { settings, credential } = current
  if (!settings.model) throw new ConfigError('保存前请设置 ANTHROPIC_MODEL。')
  if (withCredential && process.platform !== 'win32') throw new ConfigError('仅 Windows 支持加密保存凭证。')
  if (withCredential && !credential) throw new ConfigError('请先设置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。')
  describe(current)
  const message = withCredential ? '将使用 Windows 当前账户加密保存凭证。' : '不保存凭证，已有的加密凭证也会移除。'
  console.log('仅使用当前环境变量和默认值，服务地址的路径会明文保存，请勿在路径中包含密钥。')
  if (!await confirmChange(`${message}确认替换用户模型配置？`)) return
  const next: Saved = { version: 1, ...settings }
  return withCredential && credential ? { next, credential } : { next }
}

async function prepareSetup(original?: Buffer) {
  const provider = selectProvider(process.env)
  const saved = parseSaved(original)
  console.log(`模型协议  ${provider.label}`)
  let input: ReturnType<typeof openSetupInput>
  try {
    input = openSetupInput()
  } catch {
    throw new ConfigError('无法安全隐藏输入，请在交互终端运行 config setup。')
  }
  try {
    return await collectSetup(saved, { ask: input.ask, write: line => console.log(line) }, process.platform === 'win32')
  } finally {
    input.close()
  }
}

async function saveSettings(file: Awaited<ReturnType<typeof openFile>>, { next, credential }: SavePlan) {
  if (credential) {
    const value = 'authToken' in credential ? 'token:' + credential.authToken : 'key:' + credential.apiKey
    try {
      next.protectedCredential = await protectCredential(value, next.baseURL)
    } catch {
      throw new ConfigError('Windows 凭证加密失败，未写入配置。')
    }
  }
  await file.save(next)
}

export async function runConfig([action = 'show', option]: string[]) {
  try {
    if (action === 'setup' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      throw new ConfigError('配置向导需要交互终端。使用管道时请通过环境变量和 config save 配置。')
    }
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
    } else {
      const plan = action === 'setup' ? await prepareSetup(file.original) : await prepareFromEnv(option === '--with-credential')
      if (plan) {
        await saveSettings(file, plan)
        console.log('已保存至 ~/.code-lite/model.json。下次启动 ask 或 chat 时生效。')
        return 0
      }
    }
    console.log('已取消。')
    return 0
  } catch (error) {
    console.error(safeMessage(error))
    return 1
  }
}
