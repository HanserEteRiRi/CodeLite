import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { Profile } from './model-settings.ts'

const maxValue = 16 * 1024
const maxBlob = 32 * 1024
const failure = 'Windows 凭证保护操作失败。'

// 固定脚本只从管道读取数据。Base64 避免控制台编码影响字节。
const script = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $operation = [Console]::ReadLine()
  $entropy = [Convert]::FromBase64String([Console]::ReadLine())
  $data = [Convert]::FromBase64String([Console]::ReadLine())
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($operation -eq 'protect') {
    $result = [System.Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope)
  } else {
    $result = [System.Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope)
  }
  [Console]::Write([Convert]::ToBase64String($result))
} catch { exit 1 }
`

function decode(blob: string) {
  if (!blob || blob.length > maxBlob) throw new Error(failure)
  const data = Buffer.from(blob, 'base64')
  if (data.toString('base64') !== blob) throw new Error(failure)
  return data
}

async function run(operation: 'protect' | 'unprotect', input: string, baseURL: string, provider: Profile['id']) {
  if (process.platform !== 'win32') throw new Error('仅 Windows 支持本地凭证保护。')
  const root = process.env.SystemRoot
  if (!root || !/^[a-z]:\\/i.test(root) || baseURL.length > maxValue) throw new Error(failure)
  const url = URL.parse(baseURL)
  if (!url || !input || input.length > maxBlob) throw new Error(failure)
  // 调用方已经按模型接口规则处理过路径，不能再次移除 /v1。
  // 原 v1 命名空间仅留给 Anthropic，保证已有密文可读。
  const scope = provider === 'anthropic' ? 'v1' : `v2:${provider}`
  const entropy = Buffer.from(`CodeLite:credential:${scope}:${url.href}`).toString('base64')
  const data = operation === 'protect' ? Buffer.from(input) : decode(input)
  if (operation === 'protect' && data.length > maxValue) throw new Error(failure)

  const cwd = join(root, 'System32', 'WindowsPowerShell', 'v1.0')
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(join(cwd, 'powershell.exe'), args, {
      cwd, env: { SystemRoot: root, WINDIR: root }, windowsHide: true,
      timeout: 10_000, maxBuffer: maxBlob,
    }, (error, stdout) => error ? reject(new Error(failure)) : resolve(stdout))
    child.stdin?.on('error', reject)
    child.stdin?.end(`${operation}\n${entropy}\n${data.toString('base64')}\n`)
  }).catch(() => { throw new Error(failure) })

  const bytes = decode(output)
  if (operation === 'protect') return output
  if (bytes.length > maxValue) throw new Error(failure)
  return bytes.toString('utf8')
}

export async function protectCredential(value: string, baseURL: string, provider: Profile['id'] = 'anthropic'): Promise<string> {
  return run('protect', value, baseURL, provider)
}

export async function unprotectCredential(blob: string, baseURL: string, provider: Profile['id'] = 'anthropic'): Promise<string> {
  return run('unprotect', blob, baseURL, provider)
}
