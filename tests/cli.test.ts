import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url))

function runCli(...args: string[]) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.ifError(result.error)
  return result
}

test('直接启动和请求帮助时显示相同用法', () => {
  const help = runCli('--help')
  assert.equal(help.status, 0)
  assert.match(help.stdout, /CodeLite/)
  assert.match(help.stdout, /--help/)
  assert.equal(help.stderr, '')

  for (const args of [[], ['-h'], ['help']]) {
    const result = runCli(...args)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, help.stdout)
  }
})

test('输入未知参数时提示如何查看帮助，并返回失败状态', () => {
  const result = runCli('--oops')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /--help/)
})
