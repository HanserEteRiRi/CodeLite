type Check = (value: unknown) => boolean

function invalid(): never {
  throw new Error('MCP Schema 无效或包含不支持的规则。')
}

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

// 同样检查注解和未声明的字段，限制递归深度、节点总数和字符串总长。
export function boundedJson(value: unknown) {
  let remaining = 32768
  let characters = 1024 * 1024
  function visit(item: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 32) return false
    if (typeof item === 'string') return (characters -= item.length) >= 0
    if (Array.isArray(item)) {
      if (item.length > remaining) return false
      for (const child of item) if (!visit(child, depth + 1)) return false
      return true
    }
    if (record(item)) {
      for (const key of Object.keys(item)) {
        if ((characters -= key.length) < 0 || !visit(item[key], depth + 1)) return false
      }
      return true
    }
    return item === null || typeof item === 'boolean' || Number.isFinite(item)
  }
  return visit(value, 0)
}

// JSON 对象成员的顺序不影响 enum 和 const。
function keyOf(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(keyOf).join(',') + ']'
  if (!record(value)) return JSON.stringify(value)
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + keyOf(value[key])).join(',') + '}'
}

function limit(value: unknown, fallback: number, count = false) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || (count && (!Number.isSafeInteger(value) || value < 0))) invalid()
  return value
}

function typed(schema: Record<string, unknown>): Check {
  function allowed(...keys: string[]) {
    const names = new Set(['type', 'enum', 'const', 'title', 'description', 'default', 'examples', '$comment', '$schema', ...keys])
    if (Object.keys(schema).some(name => !names.has(name))) invalid()
  }
  switch (schema.type) {
    case 'object': {
      allowed('properties', 'required', 'additionalProperties', 'minProperties', 'maxProperties')
      const { properties = {}, required = [], additionalProperties = true } = schema
      if (!record(properties) || !Array.isArray(required) || !required.every(key => typeof key === 'string') ||
          new Set(required).size !== required.length) invalid()
      const fields = new Map(Object.entries(properties).map(([name, child]) => [name, compile(child)]))
      const extra = typeof additionalProperties === 'boolean' ? () => additionalProperties : compile(additionalProperties)
      const min = limit(schema.minProperties, 0, true)
      const max = limit(schema.maxProperties, Infinity, true)
      return value => {
        if (!record(value)) return false
        const keys = Object.keys(value)
        return keys.length >= min && keys.length <= max && keys.length >= required.length &&
          required.every(key => Object.hasOwn(value, key)) &&
          keys.every(key => (fields.get(key) ?? extra)(value[key]))
      }
    }
    case 'array': {
      allowed('items', 'minItems', 'maxItems')
      const item = schema.items === undefined ? undefined : compile(schema.items)
      const min = limit(schema.minItems, 0, true)
      const max = limit(schema.maxItems, Infinity, true)
      return value => Array.isArray(value) && value.length >= min && value.length <= max && (!item || value.every(item))
    }
    case 'string': {
      allowed('minLength', 'maxLength')
      const min = limit(schema.minLength, 0, true)
      const max = limit(schema.maxLength, Infinity, true)
      return value => {
        if (typeof value !== 'string') return false
        const length = Array.from(value).length
        return length >= min && length <= max
      }
    }
    case 'number':
    case 'integer': {
      allowed('minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum')
      const integer = schema.type === 'integer'
      const min = limit(schema.minimum, -Infinity)
      const max = limit(schema.maximum, Infinity)
      const lower = limit(schema.exclusiveMinimum, -Infinity)
      const upper = limit(schema.exclusiveMaximum, Infinity)
      return value => typeof value === 'number' && (!integer || Number.isInteger(value)) &&
        value >= min && value <= max && value > lower && value < upper
    }
    case 'boolean':
      allowed()
      return value => typeof value === 'boolean'
    case 'null':
      allowed()
      return value => value === null
    case undefined:
      allowed()
      return () => true
    default: invalid()
  }
}

const dialects = [
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft-07/schema#',
]

function compile(rule: unknown): Check {
  if (!record(rule)) invalid()
  for (const name of ['title', 'description', '$comment']) {
    if (Object.hasOwn(rule, name) && typeof rule[name] !== 'string') invalid()
  }
  if (rule.examples !== undefined && !Array.isArray(rule.examples)) invalid()
  if (rule.$schema !== undefined && (typeof rule.$schema !== 'string' || !dialects.includes(rule.$schema))) invalid()
  const check = typed(rule)
  const constant = Object.hasOwn(rule, 'const') ? keyOf(rule.const) : undefined
  if (rule.enum === undefined) return constant === undefined ? check : value => check(value) && keyOf(value) === constant
  if (!Array.isArray(rule.enum) || !rule.enum.length) invalid()
  const choices = new Set(rule.enum.map(keyOf))
  if (choices.size !== rule.enum.length) invalid()
  return value => {
    if (!check(value)) return false
    const key = keyOf(value)
    return choices.has(key) && (constant === undefined || constant === key)
  }
}

export function compileMcpSchema(schema: Record<string, unknown>): Check {
  if (!boundedJson(schema) || !record(schema) || schema.type !== 'object') invalid()
  const check = compile(schema)
  return value => boundedJson(value) && check(value)
}
