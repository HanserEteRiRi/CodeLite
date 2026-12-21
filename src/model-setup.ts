import { DEFAULT_CONTEXT_WINDOW } from './core/context.ts'
import {
  anthropicSettings, checkModel, ConfigError, type Profile, normalizeURL, parseCompact, parseWindow,
  type Credential, type Saved,
} from './model-settings.ts'

interface SetupIO {
  ask(prompt: string, secret?: boolean): Promise<string | undefined>
  write(line: string): void
}

export interface SavePlan {
  next: Saved
  credential?: Credential
}

export async function collectSetup(saved: Saved | undefined, io: SetupIO, windows: boolean,
  profile: Profile = anthropicSettings): Promise<SavePlan | undefined> {
  async function field<T>(prompt: string, parse: (text: string) => T, fallback = '', secret = false) {
    const label = fallback ? `${prompt} [${fallback}] ` : prompt + ' '
    while (true) {
      const answer = await io.ask(label, secret)
      if (answer === undefined) return
      try {
        return parse(answer.trim() || fallback)
      } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        io.write(error.message)
      }
    }
  }

  io.write('模型配置向导 · 回车采用方括号内的值，Ctrl+C 取消。此过程不连接模型。')
  io.write('仅在隐藏输入提示下输入凭证。模型和完整服务地址会明文保存。')
  const { defaultURL } = profile
  const model = await field('模型 ID', value => checkModel(value, profile), saved?.model)
  if (model === undefined) return

  // 不回显已有路径，也不让磁盘中的自定义地址默认接收新输入的密钥。
  const custom = saved && saved.baseURL !== defaultURL
  if (custom) io.write(`原服务为 ${new URL(saved.baseURL).origin}，请重新输入完整地址（含路径）。`)
  const baseURL = await field('服务地址', value => normalizeURL(value, profile), custom ? '' : defaultURL)
  if (baseURL === undefined) return
  const contextWindow = await field('上下文窗口（Token）', parseWindow, String(saved?.contextWindow ?? DEFAULT_CONTEXT_WINDOW))
  if (contextWindow === undefined) return
  const autoCompact = await field('自动摘要（0 关闭，1 开启，可能额外计费）', parseCompact, saved?.autoCompact ? '1' : '0')
  if (autoCompact === undefined) return

  const next: Saved = { version: 1, model, baseURL, contextWindow, autoCompact }
  const plan: SavePlan = { next }
  const existing = saved?.protectedCredential
  const keep = existing && saved.baseURL === baseURL
  let status = existing ? '移除原凭证' : '不保存凭证'
  if (windows) {
    if (existing && !keep) io.write('服务地址已改变，原凭证不能沿用。')
    const options = new Map([['1', 'API Key']])
    if (profile.id === 'anthropic') options.set('2', 'Bearer 令牌')
    options.set('3', '不保存凭证')
    if (keep) options.set('4', '保留原凭证')
    const choices = Array.from(options, ([id, name]) => `${id} ${name}`).join('，')
    const choice = await field(`凭证（${choices}）`, value => {
      if (!options.has(value)) throw new ConfigError('请选择列表中的编号。')
      return value
    }, keep ? '4' : '1')
    if (choice === undefined) return
    if (choice === '4' && existing) {
      next.protectedCredential = existing
      status = '保留原加密凭证'
    } else if (choice === '1' || choice === '2') {
      const name = choice === '1' ? 'API Key' : 'Bearer 令牌'
      const secret = await field(`${name}（隐藏输入）`, value => {
        // 加密适配器接受 16 KiB，预留认证方式前缀 token: 的空间。
        if (!/^[!-~]+$/.test(value) || value.length > 16 * 1024 - 'token:'.length) {
          throw new ConfigError('凭证需为非空的可打印 ASCII 字符，不含空格，最长 16378 字符。')
        }
        return value
      }, '', true)
      if (secret === undefined) return
      plan.credential = choice === '1' ? { apiKey: secret } : { authToken: secret }
      status = `使用 Windows 当前账户加密保存新 ${name}`
    }
  } else {
    io.write('此系统仅保存模型设置，请通过环境变量提供凭证。')
    if (keep) {
      next.protectedCredential = existing
      status = '保留原 Windows 密文，本机无法使用'
    }
  }

  io.write(`模型  ${model} · 服务  ${new URL(baseURL).origin}（省略路径）`)
  io.write(`上下文窗口  ${contextWindow} · 自动摘要  ${autoCompact ? '开启' : '关闭'} · ${status}`)
  io.write('启动时环境变量优先，可用 config show 核对生效来源。')
  const answer = await io.ask(`确认保存至 ~/.code-lite/${profile.file} 并替换原配置？ [y/N] `)
  if (answer && /^(y|yes)$/i.test(answer.trim())) return plan
}
