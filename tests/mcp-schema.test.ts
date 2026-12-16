import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileMcpSchema } from '../src/mcp-schema.ts'

await test('MCP 嵌套规则按 Unicode 码点计长，保留原值和可选字段', () => {
  const check = compileMcpSchema({
    type: 'object', required: ['names'], additionalProperties: false,
    properties: {
      names: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', minLength: 1, maxLength: 1 } },
      enabled: { type: 'boolean', title: '启用', description: '', default: true },
    },
  })
  const value = Object.freeze({ names: Object.freeze(['😀', '中']) })
  assert.ok(check(value))
  for (const names of [[], [''], ['abc'], [1], ['a', 'b', 'c']]) assert.ok(!check({ names }))
  for (const item of [null, [], {}, { ...value, enabled: 1 }, { ...value, other: true }]) assert.ok(!check(item))
})

await test('MCP 普通 JSON 键独立于原型，额外字段可分别指定规则', () => {
  const check = compileMcpSchema({
    type: 'object', properties: { ['__proto__']: { type: 'null' } }, required: ['__proto__', 'constructor'],
    additionalProperties: { type: 'integer', minimum: 1, maximum: 2 },
  })
  const base = { ['__proto__']: null }
  assert.ok(check({ ...base, constructor: 1, toString: 2 }))
  assert.ok(!check({ ...base, a: 1 }))
  assert.ok(!check({ constructor: 1, a: 1 }))
  for (const constructor of [0, 1.5, 3, '1', Infinity]) assert.ok(!check({ ...base, constructor }))
})

await test('MCP 枚举与常量同时生效，对象成员顺序不影响比较', () => {
  const check = compileMcpSchema({ type: 'object', properties: {
    x: { enum: [null, { a: 1, b: [false] }], const: { a: 1, b: [false] } },
    y: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
  } })
  assert.ok(check({ x: { b: [false], a: 1 }, y: 0.25, other: null }))
  assert.ok(!check({ x: null }))
  assert.ok(!check({ x: { a: 1, b: [true] } }))
  for (const y of [0, 1, '0.2', NaN]) assert.ok(!check({ y }))
})

await test('MCP 在编译阶段拒绝非法定义与不支持的规则，错误不回显远端内容', () => {
  for (const rule of [
    {}, { type: 'array' }, { type: 'object', required: ['x', 'x'] }, { type: 'object', properties: null },
    { type: 'object', additionalProperties: 1 }, { type: 'object', anyOf: [] },
    ...[{ pattern: 'private' }, { $ref: '#' }, { type: ['number', 'null'] }, { enum: [] }, { type: 'array', items: [] },
      { type: 'string', maxLength: -1 }, { type: 'number', minimum: '1' }, { type: 'array', minItems: 0.5 },
    ].map(x => ({ type: 'object', properties: { x } })),
  ]) {
    assert.throws(() => compileMcpSchema(rule), { message: 'MCP Schema 无效或包含不支持的规则。' })
  }
})

await test('MCP 限制规则和数据规模，未声明字段仍须是 JSON', () => {
  const check = compileMcpSchema({ type: 'object' })
  let nested: unknown = null
  for (let i = 0; i < 40; i++) nested = [nested]
  for (const extra of [nested, Array.from({ length: 33000 }, () => null), 'a'.repeat(1024 * 1024), undefined, 1n]) {
    assert.ok(!check({ extra }))
    assert.throws(() => compileMcpSchema({ type: 'object', default: extra }))
  }
  assert.ok(check({ extra: [true, null] }))
})
