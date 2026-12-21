import assert from 'node:assert/strict'
import { test } from 'node:test'
import { protectCredential, unprotectCredential } from '../src/windows-credential.ts'

const windows = process.platform === 'win32'
const address = 'https://example.invalid/api'
const value = 'authToken\n模拟凭证 $() " / +'
const failure = { message: 'Windows 凭证保护操作失败。' }

void test('当前用户可恢复模拟凭证，改地址或损坏密文时拒绝恢复', { skip: !windows }, async () => {
  const blob = await protectCredential(value, address)
  const bytes = Buffer.from(blob, 'base64')
  assert.equal(bytes.toString('base64'), blob)
  assert.ok(!bytes.includes(value))
  assert.equal(await unprotectCredential(blob, 'https://EXAMPLE.invalid:443/api'), value)
  await assert.rejects(unprotectCredential(blob, address + '/other'), failure)
  bytes[bytes.length - 1] = bytes.readUInt8(bytes.length - 1) ^ 1
  await assert.rejects(unprotectCredential(bytes.toString('base64'), address), failure)
  await assert.rejects(unprotectCredential(blob + '\n', address), failure)
  await assert.rejects(protectCredential('x'.repeat(16385), address), failure)
})

void test('非 Windows 不保存或恢复凭证', { skip: windows }, async () => {
  const unsupported = { message: '仅 Windows 支持本地凭证保护。' }
  await assert.rejects(protectCredential(value, address), unsupported)
  await assert.rejects(unprotectCredential('YQ==', address), unsupported)
})
