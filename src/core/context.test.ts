import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileContextRules, isNormalState, loadContextRules } from './context.js'

const tmpDirs: string[] = []
function tmpFile(name: string, body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'casita-ctx-'))
  tmpDirs.push(dir)
  const p = join(dir, name)
  writeFileSync(p, body)
  return p
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('compileContextRules (resolution)', () => {
  it('resolves an exact entity_id to its value, minus `match`', () => {
    const resolve = compileContextRules([
      { match: 'light.bedroom_lamp', text: 'switched circuit', normal_states: ['unavailable'] },
    ])
    expect(resolve('light.bedroom_lamp')).toEqual({
      text: 'switched circuit',
      normal_states: ['unavailable'],
    })
    expect(resolve('light.other')).toBeNull()
  })

  it('matches globs (only * is special; dots are literal)', () => {
    const resolve = compileContextRules([
      { match: 'sensor.photo_printer_*', normal_states: ['unavailable', 'unknown'] },
    ])
    expect(resolve('sensor.photo_printer_black_ink')).toEqual({
      normal_states: ['unavailable', 'unknown'],
    })
    // dot is literal: a glob anchored with '.' must not match an arbitrary char
    expect(resolve('sensorXphoto_printer_black_ink')).toBeNull()
  })

  it('treats every character but * as literal, "?" included', () => {
    // "sensor.a?" used to compile to a regex where the "a" was optional.
    const resolve = compileContextRules([{ match: 'sensor.a?', text: 'note' }])
    expect(resolve('sensor.a')).toBeNull()
    expect(resolve('sensor.')).toBeNull()
    for (const match of ['?', '*?', '(', '[', '+', '{']) {
      expect(() => compileContextRules([{ match, text: 'n' }])('sensor.a'), match).not.toThrow()
    }
  })

  it('last matching rule wins (specific overrides a preceding glob)', () => {
    const resolve = compileContextRules([
      { match: 'light.*', text: 'generic light note' },
      { match: 'light.kitchen', text: 'specific kitchen note', normal_states: ['unavailable'] },
    ])
    expect(resolve('light.kitchen')).toEqual({
      text: 'specific kitchen note',
      normal_states: ['unavailable'],
    })
    expect(resolve('light.hallway')).toEqual({ text: 'generic light note' })
  })
})

describe('loadContextRules (load + validate)', () => {
  it('returns [] for an absent file', () => {
    expect(loadContextRules(join(tmpdir(), 'does-not-exist-xyz.yaml'))).toEqual([])
    expect(loadContextRules(undefined)).toEqual([])
  })

  it('returns [] for an empty file', () => {
    expect(loadContextRules(tmpFile('empty.yaml', ''))).toEqual([])
  })

  it('parses a valid file', () => {
    const p = tmpFile(
      'ctx.yaml',
      `context:
  - match: "sensor.photo_printer_*"
    text: "printer sleeps"
    normal_states: [unavailable, unknown]
`,
    )
    expect(loadContextRules(p)).toEqual([
      {
        match: 'sensor.photo_printer_*',
        text: 'printer sleeps',
        normal_states: ['unavailable', 'unknown'],
      },
    ])
  })

  it('THROWS on an unknown key (strict allowlist catches typos)', () => {
    const p = tmpFile(
      'typo.yaml',
      `context:
  - match: "light.x"
    normal_state: [unavailable]   # typo: singular
`,
    )
    expect(() => loadContextRules(p)).toThrow(/invalid|normal_state/i)
  })

  it('THROWS when a rule sets neither text nor normal_states', () => {
    const p = tmpFile('bare.yaml', `context:\n  - match: "light.x"\n`)
    expect(() => loadContextRules(p)).toThrow(/at least one/i)
  })

  it('THROWS on malformed YAML', () => {
    const p = tmpFile('bad.yaml', 'context:\n  - match: "x"\n   bad: : :\n')
    expect(() => loadContextRules(p)).toThrow()
  })
})

describe('isNormalState (write-time membership)', () => {
  const now = new Date('2026-06-05T12:00:00Z')
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString()

  it('true only when the current state is in normal_states (no cadence = blind mute)', () => {
    const ctx = { text: 'note', normal_states: ['unavailable', 'unknown'] }
    expect(isNormalState(ctx, 'unavailable', null, now)).toBe(true) // blind: silence is fine
    expect(isNormalState(ctx, 'unknown', ago(999), now)).toBe(true) // even if silent for ages
    expect(isNormalState(ctx, 'on', null, now)).toBe(false) // a non-declared state surfaces
  })

  it('defaults to false (-> surfaces) for null context, text-only, or null state', () => {
    expect(isNormalState(null, 'unavailable', null, now)).toBe(false) // unannotated
    expect(isNormalState({ text: 'advisory only' }, 'unavailable', null, now)).toBe(false) // no normal_states
    expect(isNormalState({ normal_states: ['off'] }, null, null, now)).toBe(false) // redacted/missing state
  })

  it('ALIVE-AWARE: max_silence_h mutes a normal state only while reporting fresh', () => {
    const ctx = { normal_states: ['off'], max_silence_h: 24 }
    expect(isNormalState(ctx, 'off', ago(8), now)).toBe(true) // asleep but reported 8h ago -> muted
    expect(isNormalState(ctx, 'off', ago(48), now)).toBe(false) // silent 48h > 24h -> surfaces (dead)
    expect(isNormalState(ctx, 'off', null, now)).toBe(false) // can't prove alive -> surfaces
    expect(isNormalState(ctx, 'on', ago(1), now)).toBe(false) // not a declared normal state
  })
})
