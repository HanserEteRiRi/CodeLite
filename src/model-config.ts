import { homedir } from 'node:os'
import { cliName } from './cli.ts'
import { ConfigStoreError, openConfigFile } from './config-store.ts'
import { confirmChange } from './confirm.ts'
import { DEFAULT_CONTEXT_WINDOW } from './core/context.ts'
import { selectProvider, type ModelProvider } from './model-provider.ts'
import {
  anthropicSettings, checkModel, ConfigError, openAISettings, type Profile, normalizeURL, parseCompact, parseSaved, parseWindow, runLimits,
  type Credential, type Saved, type Settings,
} from './model-settings.ts'
import { collectSetup, type SavePlan } from './model-setup.ts'
import { openSetupInput } from './setup-input.ts'
import { protectCredential, unprotectCredential } from './windows-credential.ts'

function selectConfig(env: NodeJS.ProcessEnv) {
  const provider = selectProvider(env)
  const profile = provider.id === 'openai' ? openAISettings : anthropicSettings
  return { provider, profile }
}

type Selection = ReturnType<typeof selectConfig>
const openFile = (profile: Profile) => openConfigFile(homedir(), profile.file, 64 * 1024)

export type ModelConfig = Settings & Credential & { provider: ModelProvider }

function safeMessage(error: unknown, profile?: Profile) {
  return error instanceof ConfigError || error instanceof ConfigStoreError ? error.message :
    `无法处理用户模型配置，请检查 ~/.code-lite/${profile?.file ?? 'model.json'} 的格式、权限和大小（上限 64 KiB）。`
}

function resolveSettings(env: NodeJS.ProcessEnv, { provider, profile }: Selection, saved?: Saved) {
  const { prefix, defaultURL } = profile
  const model = env[`${prefix}_MODEL`]?.trim()
  const baseURL = env[`${prefix}_BASE_URL`]?.trim()
  const window = env.CODELITE_CONTEXT_WINDOW?.trim()
  const compact = env.CODELITE_AUTO_COMPACT?.trim()
  const settings = {
    model: model ? checkModel(model, profile) : saved?.model ?? '',
    baseURL: baseURL ? normalizeURL(baseURL, profile) : saved?.baseURL ?? defaultURL,
    contextWindow: window === undefined ? saved?.contextWindow ?? DEFAULT_CONTEXT_WINDOW : parseWindow(window),
    autoCompact: compact === undefined ? saved?.autoCompact ?? false : parseCompact(compact),
  }
  const authToken = profile.id === 'anthropic' && env.ANTHROPIC_AUTH_TOKEN?.trim()
  const apiKey = env[`${prefix}_API_KEY`]?.trim()
  const credential: Credential | undefined = authToken ? { authToken } : apiKey ? { apiKey } : undefined
  const source = (fromEnv: boolean) => fromEnv ? '环境变量' : saved ? '用户配置' : '默认'
  const sources = {
    provider: env.CODELITE_PROVIDER?.trim() ? '环境变量' : '默认',
    model: settings.model ? source(Boolean(model)) : '未设置',
    baseURL: source(Boolean(baseURL)),
    contextWindow: source(window !== undefined),
    autoCompact: source(compact !== undefined),
    credential: credential ? authToken ? '环境变量 ANTHROPIC_AUTH_TOKEN' : `环境变量 ${prefix}_API_KEY`
      : saved?.protectedCredential ? '用户配置（Windows 加密，未解密）' : '未设置',
  }
  // 进程提供的密钥不能被磁盘中的地址重定向。已保存的密钥只能用于原来的完整服务地址。
  let warning: string | undefined
  if ((credential || profile.id === 'anthropic' && env.ANTHROPIC_CUSTOM_HEADERS?.trim()) && !baseURL && settings.baseURL !== defaultURL) {
    warning = `使用环境变量凭证访问自定义服务时，必须同时设置 ${prefix}_BASE_URL。`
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

async function unlock(blob: string, baseURL: string, profile: Profile): Promise<Credential> {
  try {
    const value = await unprotectCredential(blob, baseURL, profile.id)
    if (profile.id === 'anthropic' && value.startsWith('token:') && value.length > 6) return { authToken: value.slice(6) }
    if (value.startsWith('key:') && value.length > 4) return { apiKey: value.slice(4) }
  } catch {
    // 不把系统错误或解密内容返回给终端。
  }
  throw new ConfigError('无法为此地址解密已保存的 Windows 凭证，请核对账户和服务地址或重新保存。')
}

export async function modelConfig(env: NodeJS.ProcessEnv): Promise<ModelConfig | string> {
  let profile: Profile | undefined
  try {
    const selection = selectConfig(env)
    profile = selection.profile
    const saved = parseSaved((await openFile(profile)).original, profile)
    const { provider, settings, credential, warning } = resolveSettings(env, selection, saved)
    if (warning) return warning
    const auth = credential ?? (saved?.protectedCredential && await unlock(saved.protectedCredential, settings.baseURL, profile))
    if (!settings.model || !auth) {
      const token = profile.id === 'anthropic' ? '（或 ANTHROPIC_AUTH_TOKEN）' : ''
      return `请设置 ${profile.prefix}_MODEL 和 ${profile.prefix}_API_KEY${token}。运行 ${cliName} config setup 进行配置，或用 ${cliName} config show 查看来源。离线体验请运行 ${cliName} demo。`
    }
    return { provider, ...settings, ...auth }
  } catch (error) {
    return safeMessage(error, profile)
  }
}

async function prepareFromEnv(selection: Selection, withCredential: boolean): Promise<SavePlan | undefined> {
  // 完整替换只使用当前进程的值，避免把旧服务的凭证带到新地址。
  const { profile } = selection
  const current = resolveSettings(process.env, selection)
  const { settings, credential } = current
  if (!settings.model) throw new ConfigError(`保存前请设置 ${profile.prefix}_MODEL。`)
  if (withCredential && process.platform !== 'win32') throw new ConfigError('仅 Windows 支持加密保存凭证。')
  if (withCredential && !credential) {
    throw new ConfigError(profile.id === 'openai' ? '请先设置 OPENAI_API_KEY。' : '请先设置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。')
  }
  describe(current)
  const message = withCredential ? '将使用 Windows 当前账户加密保存凭证。' : '不保存凭证，已有的加密凭证也会移除。'
  console.log('仅使用当前环境变量和默认值，服务地址的路径会明文保存，请勿在路径中包含密钥。')
  if (!await confirmChange(`${message}确认替换用户模型配置？`)) return
  const next: Saved = { version: 1, ...settings }
  return withCredential && credential ? { next, credential } : { next }
}

async function prepareSetup({ provider, profile }: Selection, original?: Buffer) {
  const saved = parseSaved(original, profile)
  console.log(`模型协议  ${provider.label}`)
  let input: ReturnType<typeof openSetupInput>
  try {
    input = openSetupInput()
  } catch {
    throw new ConfigError('无法安全隐藏输入，请在交互终端运行 config setup。')
  }
  try {
    return await collectSetup(saved, { ask: input.ask, write: line => console.log(line) }, process.platform === 'win32', profile)
  } finally {
    input.close()
  }
}

async function saveSettings(file: Awaited<ReturnType<typeof openFile>>, { next, credential }: SavePlan, profile: Profile) {
  if (credential) {
    const value = 'authToken' in credential ? 'token:' + credential.authToken : 'key:' + credential.apiKey
    try {
      next.protectedCredential = await protectCredential(value, next.baseURL, profile.id)
    } catch {
      throw new ConfigError('Windows 凭证加密失败，未写入配置。')
    }
  }
  await file.save(next)
}

export async function runConfig([action = 'show', option]: string[]) {
  let profile: Profile | undefined
  try {
    const selection = selectConfig(process.env)
    profile = selection.profile
    if (action === 'setup' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      throw new ConfigError('配置向导需要交互终端。使用管道时请通过环境变量和 config save 配置。')
    }
    const file = await openFile(profile)
    if (action === 'show') {
      const { maxSteps, maxRetries } = runLimits(process.env)
      describe(resolveSettings(process.env, selection, parseSaved(file.original, profile)))
      console.log(`当前进程  每轮最多 ${maxSteps} 步 · 每个模型请求最多重试 ${maxRetries} 次`)
      return 0
    }
    if (action === 'clear') {
      if (!file.original) {
        console.log('没有已保存的用户模型配置。')
        return 0
      }
      if (await confirmChange(`确认清除 ~/.code-lite/${profile.file} 中的模型配置和已保存的凭证？`)) {
        await file.save(undefined)
        console.log('已清除用户模型配置，环境变量仍然有效。')
        return 0
      }
    } else {
      const plan = action === 'setup' ? await prepareSetup(selection, file.original) : await prepareFromEnv(selection, option === '--with-credential')
      if (plan) {
        await saveSettings(file, plan, profile)
        console.log(`已保存至 ~/.code-lite/${profile.file}。下次启动 ask 或 chat 时生效。`)
        return 0
      }
    }
    console.log('已取消。')
    return 0
  } catch (error) {
    console.error(safeMessage(error, profile))
    return 1
  }
}
