import { describe, expect, it } from 'vitest'
import { CasitaError } from '../lib/errors.js'
import {
  bindParams,
  coerceParam,
  listViews,
  parseParamDefaults,
  parseParamFlags,
  referencedParams,
  resolveSqlSource,
} from './sql-view.js'

describe('resolveSqlSource', () => {
  it('treats a bare string as inline SQL', () => {
    expect(resolveSqlSource('SELECT 1').source).toBe('inline')
  })
  it('resolves a prebaked :alias', () => {
    const r = resolveSqlSource(':maintenance')
    expect(r.source).toBe(':maintenance')
    expect(r.sql).toMatch(/SELECT/i)
  })
  it('rejects an unknown alias', () => {
    expect(() => resolveSqlSource(':nope_nope')).toThrow(CasitaError)
  })
  it('rejects a malformed alias', () => {
    expect(() => resolveSqlSource(':../etc/passwd')).toThrow(CasitaError)
  })
  it('rejects stdin', () => {
    expect(() => resolveSqlSource('-')).toThrow(CasitaError)
  })
})

describe('parseParamDefaults', () => {
  it('extracts -- @param name=default lines', () => {
    expect(parseParamDefaults('-- @param bat=20\n-- @param class=battery\nSELECT 1')).toEqual({
      bat: '20',
      class: 'battery',
    })
  })
})

describe('referencedParams', () => {
  it('finds bound params', () => {
    expect(referencedParams('SELECT * WHERE x < :bat AND y = :class').sort()).toEqual([
      'bat',
      'class',
    ])
  })
  it('ignores params inside string literals', () => {
    expect(referencedParams("SELECT * WHERE label = 'time::30' AND x < :bat")).toEqual(['bat'])
  })
  // Regression: an apostrophe in a doc comment (HA's) must not unbalance the
  // string scanner and swallow the real :bat reference further down.
  it("survives an apostrophe in a comment (HA's)", () => {
    const sql = "-- maintenance: HA's attention view\nSELECT * WHERE state_num < :bat"
    expect(referencedParams(sql)).toEqual(['bat'])
  })
})

describe('coerceParam', () => {
  it('coerces integers and floats, leaves words', () => {
    expect(coerceParam('20')).toBe(20)
    expect(coerceParam('-5')).toBe(-5)
    expect(coerceParam('1.5')).toBe(1.5)
    expect(coerceParam('temperature')).toBe('temperature')
  })
})

describe('bindParams', () => {
  it('merges defaults with overrides and binds only referenced params', () => {
    const sql = '-- @param bat=20\nSELECT * WHERE state_num < :bat'
    expect(bindParams(sql, {})).toEqual({ bat: 20 })
    expect(bindParams(sql, { bat: '50' })).toEqual({ bat: 50 })
  })
  it('drops an override that the SQL never references (node:sqlite rejects unknown)', () => {
    expect(bindParams('SELECT * WHERE x < :bat', { bat: '5', extra: 'x' })).toEqual({ bat: 5 })
  })
  it('throws a friendly error when a referenced param has no value', () => {
    expect(() => bindParams('SELECT * WHERE x < :bat', {})).toThrow(/missing --param bat/)
  })
})

describe('parseParamFlags', () => {
  it('splits k=v on the first =', () => {
    expect(parseParamFlags(['bat=20', 'q=a=b'])).toEqual({ bat: '20', q: 'a=b' })
  })
  it('rejects a flag without =', () => {
    expect(() => parseParamFlags(['oops'])).toThrow(CasitaError)
  })
})

describe('listViews', () => {
  it('enumerates the prebaked views with docs + default params', () => {
    const views = listViews()
    const aliases = views.map((v) => v.alias)
    expect(aliases).toEqual(
      expect.arrayContaining(['maintenance', 'active', 'stale', 'rollup', 'sensors']),
    )
    const maint = views.find((v) => v.alias === 'maintenance')
    expect(maint?.params).toEqual({ bat: '20' })
    expect(maint?.doc).toMatch(/attention/i)
  })
})
