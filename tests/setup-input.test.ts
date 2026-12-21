import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import type { ReadStream, WriteStream } from 'node:tty'
import { openSetupInput } from '../src/setup-input.ts'

function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(raw: boolean) { this.isRaw = raw },
  })
  const output = Object.assign(new PassThrough(), { isTTY: true })
  let screen = ''
  output.on('data', (chunk: Buffer) => { screen += chunk.toString() })
  const open = () => openSetupInput(input as unknown as ReadStream, output as unknown as WriteStream)
  return { input, output, open, screen: () => screen }
}

void test('配置向导隐藏粘贴、退格与重绘，隔离残留输入和剪切内容', async () => {
  const { input, open, screen } = terminal()
  const session = open()
  try {
    const key = session.ask('密钥> ', true)
    assert.equal(input.isRaw, true)
    input.write('discard\x15sampleZ\x7f\x0c\rnext\rmore')
    assert.equal(await key, 'sample')
    assert.equal(screen(), '密钥> \r\n')
    const model = session.ask('模型> ')
    input.write('\x1b[A\x19abc\x7fD\r')
    assert.equal(await model, 'abD')
    assert.match(screen(), /模型> /)
    assert.match(screen(), /abc/)
    assert.doesNotMatch(screen(), /sample|discard|more|next/)
  } finally {
    session.close()
  }
  assert.equal(input.isRaw, false)
  assert.equal(input.listenerCount('data'), 0)
})

for (const action of ['Ctrl+C', 'Ctrl+D', 'EOF', 'close']) {
  void test('配置向导取消当前和后续问题 ' + action, async () => {
    const { input, open, screen } = terminal()
    const session = open()
    const key = session.ask('密钥> ', true)
    if (action === 'Ctrl+C') input.write('partial\x03rest\r')
    if (action === 'Ctrl+D') input.write('\x04')
    if (action === 'EOF') input.end('partial')
    if (action === 'close') session.close()
    assert.equal(await key, undefined)
    assert.equal(await session.ask('后续'), undefined)
    session.close()
    assert.equal(input.isRaw, false)
    assert.equal(screen(), '密钥> \r\n')
  })
}

void test('配置向导拒绝重定向和无法开启原始模式的终端', () => {
  const { input, output, open, screen } = terminal()
  input.isTTY = false
  assert.throws(open, /无法安全隐藏/)
  input.isTTY = true
  output.isTTY = false
  assert.throws(open, /无法安全隐藏/)
  output.isTTY = true
  input.setRawMode = () => {}
  assert.throws(open, /无法安全隐藏/)
  assert.equal(screen(), '')
})
