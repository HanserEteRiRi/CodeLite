import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectSetup } from '../src/model-setup.ts'
import { openAISettings, type Profile, type Saved } from '../src/model-settings.ts'
import { parseArgs } from '../src/cli.ts'

const previous: Saved = {
  version: 1, model: 'example', baseURL: 'https://gateway.invalid/private-route',
  contextWindow: 72000, autoCompact: true, protectedCredential: 'fakeBlob',
}

async function setup(answers: string[], saved?: Saved, windows = true, profile?: Profile) {
  const messages: string[] = []
  const secrets: string[] = []
  const result = await collectSetup(saved, {
    ask(prompt, secret) {
      messages.push(prompt)
      const answer = answers.shift()
      if (secret && answer) secrets.push(answer)
      return Promise.resolve(answer)
    },
    write: line => messages.push(line),
  }, windows, profile)
  const output = messages.join('\n')
  assert.doesNotMatch(output, /fakeBlob|fixture-secret|private-route/)
  assert.deepEqual(answers, [])
  return { result, output, secrets }
}

await test('向导只接受独立命令，参数中不接受密钥', () => {
  assert.equal(parseArgs(['config', 'setup']), 'config')
  assert.equal(parseArgs(['config', 'setup', 'fixture-secret']), 'invalid-config')
  assert.equal(parseArgs(['config', 'setup', '--with-credential']), 'invalid-config')
})

await test('首次设置逐项重试无效输入，凭证只经隐藏输入并与普通设置分离', async () => {
  const { result, secrets } = await setup([
    '', 'invalid id', 'my-model', 'http://gateway.invalid', '', '8192', '90000', 'x', '1',
    'bad', '1', '', 'fixture-secret', 'y',
  ])
  assert.deepEqual(secrets, ['fixture-secret'])
  assert.deepEqual(result, {
    next: { version: 1, model: 'my-model', baseURL: 'https://api.anthropic.com', contextWindow: 90000, autoCompact: true },
    credential: { apiKey: 'fixture-secret' },
  })
})

await test('同一地址可保留原密文，切换路径后不能沿用', async () => {
  const keep = await setup(['', previous.baseURL + '/v1/', '', '', '', 'yes'], previous)
  assert.deepEqual(keep.result?.next, previous)
  const changed = await setup(['other', 'https://gateway.invalid/changed', '', '0', '4', '2', 'fixture-secret', 'y'], previous)
  assert.deepEqual(changed.secrets, ['fixture-secret'])
  assert.equal(changed.result?.next.protectedCredential, undefined)
  assert.equal(changed.result?.next.autoCompact, false)
  assert.deepEqual(changed.result?.credential, { authToken: 'fixture-secret' })
})

await test('仅保存设置明确移除旧凭证，非 Windows 不询问凭证', async () => {
  const remove = await setup(['', previous.baseURL, '', '', '3', 'y'], previous)
  assert.equal(remove.result?.next.model, previous.model)
  assert.equal(remove.result?.next.protectedCredential, undefined)
  assert.match(remove.output, /移除/)
  const plain = await setup(['local', '', '', '', 'y'], undefined, false)
  assert.equal(plain.result?.next.model, 'local')
  assert.equal(plain.result?.credential, undefined)
  assert.deepEqual(plain.secrets, [])
})

await test('各阶段输入终止或最终确认回车均不生成待保存配置', async () => {
  const answers = ['model', '', '', '', '1', 'fixture-secret', '']
  for (let i = 0; i <= answers.length; i++) {
    assert.equal((await setup(answers.slice(0, i))).result, undefined)
  }
})

await test('OpenAI 向导只接受 API Key，保留同址凭证或不保存', async () => {
  const fresh = await setup(['model', '', '', '', '2', '1', 'fixture-secret', 'y'], undefined, true, openAISettings)
  assert.doesNotMatch(fresh.output, /Bearer|model\.json/)
  assert.match(fresh.output, /openai\.json/)
  assert.match(fresh.output, /请选择列表中的编号/)
  assert.deepEqual(fresh.secrets, ['fixture-secret'])
  assert.deepEqual(fresh.result?.credential, { apiKey: 'fixture-secret' })
  assert.equal(fresh.result?.next.baseURL, 'https://api.openai.com')
  const keep = await setup(['', previous.baseURL + '/v1/', '', '', '4', 'y'], previous, true, openAISettings)
  assert.deepEqual(keep.result?.next, previous)
  const changed = await setup(['', 'https://gateway.invalid/new', '', '', '4', '3', 'y'], previous, true, openAISettings)
  assert.equal(changed.result?.next.protectedCredential, undefined)
  assert.match(changed.output, /移除原凭证/)
})
