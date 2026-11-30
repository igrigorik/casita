import { describe, expect, it } from 'vitest'
import { CasitaError } from '../lib/errors.js'
import { prepareView } from './view.js'

const env = {
  ha: { url: 'http://ha', ts: 'now', catalog_age_s: 1 },
  result: {
    count: 2,
    entities: [
      { entity_id: 'a', state: 'on' },
      { entity_id: 'b', state: 'off' },
    ],
  },
}

describe('prepareView', () => {
  it('passes through when no view', () => {
    expect(prepareView(undefined)(env)).toBe(env)
  })

  it('projects with an inline JMESPath expression', () => {
    expect(prepareView('result.count')(env)).toBe(2)
  })

  it('projects nested arrays', () => {
    expect(prepareView('result.entities[*].entity_id')(env)).toEqual(['a', 'b'])
  })

  it('filters with predicates', () => {
    expect(prepareView("result.entities[?state=='on'].entity_id")(env)).toEqual(['a'])
  })

  it('prepareView rejects a bad expression before there is anything to project', () => {
    // So a command can check its --view first and run only if it will be able to answer.
    expect(() => prepareView('[')).toThrow(/Syntax error/)
    expect(() => prepareView('result.[')).toThrow(CasitaError)
    expect(() => prepareView(':definitely-not-a-view')).toThrow(/unknown alias/)
    expect(prepareView(undefined)({ a: 1 })).toEqual({ a: 1 })
    expect(prepareView('a')({ a: 1 })).toBe(1)
  })

  it('an expression that parses can still fail on the data it meets', () => {
    const project = prepareView('length(fired)') // parses
    expect(() => project({ fired: true })).toThrow(/Invalid type/)
  })

  it('rejects stdin token', () => {
    expect(() => prepareView('-')(env)).toThrow(CasitaError)
  })

  it('errors on unknown alias', () => {
    expect(() => prepareView(':does_not_exist')(env)).toThrow(CasitaError)
  })

  it('resolves the package-local :compact alias', () => {
    const out = prepareView(':compact')(env) as { result: { entities: { id: string }[] } }
    expect(out.result.entities.map((e) => e.id)).toEqual(['a', 'b'])
  })
})
