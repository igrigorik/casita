import { describe, expect, it } from 'vitest'
import { CasitaError } from '../lib/errors.js'
import { buildInput } from './input.js'

describe('buildInput', () => {
  it('parses --input JSON', () => {
    expect(buildInput({ input: '{"level":30}' })).toEqual({ level: 30 })
  })

  it('overlays --set with coercion', () => {
    expect(buildInput({ set: ['/level=30', '/on=true', '/label=kitchen'] })).toEqual({
      level: 30,
      on: true,
      label: 'kitchen',
    })
  })

  it('rejects a nested path and points at --input', () => {
    for (const set of ['/items/0/id=abc', '/a/b=1', '/a/4294967294=1']) {
      expect(() => buildInput({ set: [set] }), set).toThrow(/nested path.*--input/)
    }
  })

  it('takes nested values through --input', () => {
    expect(buildInput({ input: '{"items":[{"id":"abc"}]}', set: ['/level=3'] })).toEqual({
      items: [{ id: 'abc' }],
      level: 3,
    })
  })

  it('cannot reach shared state through a path', () => {
    // Each of these used to mutate something every later call in the process depends on.
    const attempts = [
      '/__proto__/polluted=1',
      '/constructor/prototype/polluted=1',
      '/hasOwnProperty/call=1',
      '/toString/polluted=1',
    ]
    for (const set of attempts) expect(() => buildInput({ set: [set] }), set).toThrow(CasitaError)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(typeof Object.prototype.hasOwnProperty.call).toBe('function')
    expect(
      (Object.prototype.toString as unknown as Record<string, unknown>).polluted,
    ).toBeUndefined()
  })

  it('treats a field named like a builtin as plain data', () => {
    const built = buildInput({ set: ['/__proto__=1', '/toString=x', '/constructor=y'] })
    expect(Object.keys(built).sort()).toEqual(['__proto__', 'constructor', 'toString'])
    expect(Object.getPrototypeOf(built)).toBe(Object.prototype) // prototype not swapped
    expect(JSON.parse(JSON.stringify(built))).toEqual(
      JSON.parse('{"__proto__":1,"toString":"x","constructor":"y"}'),
    )
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('merges --input and --set (set wins)', () => {
    expect(buildInput({ input: '{"level":10}', set: ['/level=99'] })).toEqual({ level: 99 })
  })

  it('rejects non-object --input', () => {
    expect(() => buildInput({ input: '[1,2]' })).toThrow(CasitaError)
  })

  it('rejects an --input that was given and is empty', () => {
    // "" is not "no input": it was typed, and it is not a JSON object.
    for (const input of ['', ' ', 'null', '"x"', '7']) {
      expect(() => buildInput({ input }), JSON.stringify(input)).toThrow(CasitaError)
    }
    expect(buildInput({})).toEqual({})
    expect(buildInput({ input: undefined, set: [] })).toEqual({})
  })

  it('rejects malformed --set', () => {
    for (const set of ['level=30', '/=30', '=30', '/level', '']) {
      expect(() => buildInput({ set: [set] }), JSON.stringify(set)).toThrow(CasitaError)
    }
  })
})
