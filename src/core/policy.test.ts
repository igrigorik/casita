import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  EMPTY_POLICY,
  evaluateWrite,
  isReadAllowed,
  type Policy,
  parsePolicy,
  STARTER_POLICY,
  starterConfigYaml,
} from './policy.js'

// The starter with writes turned on the way its comments tell the owner to.
const WRITES_ON: Policy = {
  ...STARTER_POLICY,
  write: { ...STARTER_POLICY.write, allowPrefixes: ['script.casita_'] },
}

describe('isReadAllowed', () => {
  it('requires exposure (the master gate) regardless of policy', () => {
    expect(isReadAllowed({ exposed: false, entityId: 'sensor.x', policy: EMPTY_POLICY })).toBe(
      false,
    )
    expect(isReadAllowed({ exposed: true, entityId: 'sensor.x', policy: EMPTY_POLICY })).toBe(true)
  })

  it('subtracts read.deny_domains and read.deny_entities from the exposed set', () => {
    const policy: Policy = {
      read: { denyDomains: ['camera'], denyEntities: ['sensor.secret_*'] },
      write: { allowPrefixes: [], denyDomains: [], denyEntities: [] },
    }
    expect(isReadAllowed({ exposed: true, entityId: 'camera.driveway', policy })).toBe(false)
    expect(isReadAllowed({ exposed: true, entityId: 'sensor.secret_code', policy })).toBe(false)
    expect(isReadAllowed({ exposed: true, entityId: 'sensor.temperature', policy })).toBe(true)
  })

  it('reads a lock by default (the starter denies no reads)', () => {
    expect(
      isReadAllowed({ exposed: true, entityId: 'lock.front_door', policy: STARTER_POLICY }),
    ).toBe(true)
  })
})

describe('evaluateWrite', () => {
  it('denies everything under EMPTY_POLICY (fail-closed)', () => {
    const d = evaluateWrite('script.casita_x', EMPTY_POLICY)
    expect(d.allowed).toBe(false)
    expect(d.code).toBe('WRITE_NOT_ALLOWED')
  })

  it('denies non-allow-prefixed targets', () => {
    const d = evaluateWrite('script.other_thing', WRITES_ON)
    expect(d.allowed).toBe(false)
    expect(d.code).toBe('WRITE_NOT_ALLOWED')
  })

  it('allows allow-prefixed targets that match no deny rule', () => {
    expect(evaluateWrite('script.casita_turn_off_backyard_lights', WRITES_ON).allowed).toBe(true)
  })

  it('a deny rule overrides the allowlist, and says what it matched on', () => {
    // matches script.casita_ prefix AND the *garage* deny glob → WRITE_DENIED
    const d = evaluateWrite('script.casita_open_garage', WRITES_ON)
    expect(d.allowed).toBe(false)
    expect(d.code).toBe('WRITE_DENIED')
    expect(d.reason).toMatch(/matches a deny rule.*entity id/)
  })

  it('only * is special in a deny glob; every other character is literal', () => {
    const deny = (glob: string): Policy => ({
      ...WRITES_ON,
      write: { ...WRITES_ON.write, denyEntities: [glob] },
    })
    // "?" used to reach the regex engine: "x?" made the x optional, so this rule
    // denied a script it does not name.
    expect(evaluateWrite('script.casita_x', deny('script.casita_x?')).allowed).toBe(true)
    // ...and a rule that could not compile threw on every check instead of answering.
    for (const glob of [
      '?',
      '??',
      '*?',
      '+',
      '(',
      ')',
      '[',
      ']',
      '{',
      '}',
      '|',
      '^',
      '$',
      '\\',
      '.',
    ]) {
      expect(() => evaluateWrite('script.casita_porch_on', deny(glob)), glob).not.toThrow()
      expect(
        () =>
          isReadAllowed({
            exposed: true,
            entityId: 'light.x',
            policy: { ...EMPTY_POLICY, read: { denyDomains: [], denyEntities: [glob] } },
          }),
        glob,
      ).not.toThrow()
    }
    expect(evaluateWrite('script.casita_porch_on', deny('script.casita_*_on')).code).toBe(
      'WRITE_DENIED',
    )
    expect(evaluateWrite('script.casita_porch_on', deny('script.casita_porch_o')).allowed).toBe(
      true,
    ) // anchored
  })

  it('never allows a non-script entity, whatever the policy says', () => {
    // A Policy built in code can carry prefixes the config parser would reject. The
    // dispatcher only ever calls script.<object_id>, so anything else must stop here.
    const wide: Policy = {
      read: { denyDomains: [], denyEntities: [] },
      write: { allowPrefixes: ['scene.', 'lock.', ''], denyDomains: [], denyEntities: [] },
    }
    for (const id of ['scene.unlock_front_door', 'lock.front_door', 'light.kitchen', 'script']) {
      const d = evaluateWrite(id, wide)
      expect(d.allowed, id).toBe(false)
      expect(d.code, id).toBe('WRITE_NOT_ALLOWED')
    }
    expect(evaluateWrite('script.anything', wide).allowed).toBe(true)
  })
})

describe('parsePolicy', () => {
  it('returns EMPTY_POLICY for absent policy (fail-closed)', () => {
    expect(parsePolicy(undefined)).toEqual(EMPTY_POLICY)
    expect(parsePolicy(null)).toEqual(EMPTY_POLICY)
  })

  it('parses snake_case read/write sections', () => {
    const p = parsePolicy({
      read: { deny_domains: ['camera'], deny_entities: ['sensor.x_*'] },
      write: {
        allow_prefixes: ['script.casita_'],
        deny_domains: ['lock'],
        deny_entities: ['*garage*'],
      },
    })
    expect(p.read.denyDomains).toEqual(['camera'])
    expect(p.write.allowPrefixes).toEqual(['script.casita_'])
    expect(p.write.denyEntities).toEqual(['*garage*'])
  })

  it('defaults omitted lists to empty', () => {
    const p = parsePolicy({ write: { allow_prefixes: ['script.'] } })
    expect(p.read.denyDomains).toEqual([])
    expect(p.write.denyDomains).toEqual([])
    expect(p.write.allowPrefixes).toEqual(['script.'])
  })

  it('rejects an allow prefix that is not a script prefix', () => {
    for (const prefix of ['scene.', 'lock.', '', 'script', 'Script.casita_']) {
      expect(
        () => parsePolicy({ write: { allow_prefixes: ['script.casita_', prefix] } }),
        JSON.stringify(prefix),
      ).toThrow(/not a script prefix/)
    }
    expect(() =>
      parsePolicy({ write: { allow_prefixes: ['script.', 'script.casita_'] } }),
    ).not.toThrow()
  })

  it('rejects unknown top-level keys (fail loud)', () => {
    expect(() => parsePolicy({ reed: {} })).toThrow(/unknown key 'reed'/)
  })

  it('rejects unknown section keys', () => {
    expect(() => parsePolicy({ write: { allow_prefix: ['x'] } })).toThrow(
      /unknown key 'allow_prefix'/,
    )
  })

  it('rejects wrong types', () => {
    expect(() => parsePolicy({ read: { deny_domains: 'camera' } })).toThrow(
      /must be a list of strings/,
    )
    expect(() => parsePolicy({ write: [] })).toThrow(/must be a mapping/)
    expect(() => parsePolicy('nope')).toThrow(/policy must be a mapping/)
  })
})

describe('STARTER template', () => {
  it('ships with writes off: nothing can be run', () => {
    expect(STARTER_POLICY.write.allowPrefixes).toEqual([])
    for (const id of ['script.casita_porch_on', 'script.anything', 'script.']) {
      expect(evaluateWrite(id, STARTER_POLICY).allowed, id).toBe(false)
    }
  })

  it('carries only deny rules that can match a script', () => {
    // Only script.* can ever be run, so a rule on another domain is dead weight that
    // reads as protection.
    expect(STARTER_POLICY.write.denyDomains).toEqual([])
    for (const glob of STARTER_POLICY.write.denyEntities) {
      expect(glob.startsWith('*') || glob.startsWith('script.'), glob).toBe(true)
    }
  })

  it("the generated config's policy block parses to STARTER_POLICY", () => {
    const yaml = starterConfigYaml('http://ha.test:8123')
    const parsed = parseYaml(yaml) as { ha_url: string; policy: unknown }
    expect(parsed.ha_url).toBe('http://ha.test:8123')
    expect(parsePolicy(parsed.policy)).toEqual(STARTER_POLICY)
  })

  it('round-trips through a written file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'casita-init-'))
    try {
      const p = join(dir, 'config.yaml')
      writeFileSync(p, starterConfigYaml('http://x:8123'))
      const reread = parseYaml(readFileSync(p, 'utf-8')) as { policy: unknown }
      expect(parsePolicy(reread.policy)).toEqual(STARTER_POLICY)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
