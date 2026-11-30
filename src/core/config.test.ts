import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CasitaError } from '../lib/errors.js'
import { resolveConfig, resolveConfigNoToken, tryResolveAdminToken } from './config.js'
import { isReadAllowed } from './policy.js'

describe('config resolution', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-cfg-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('flag > env for URL', () => {
    const c = resolveConfigNoToken({
      url: 'http://flag:8123',
      homeDir: home,
      env: { CASITA_HA_URL: 'http://env:8123' },
    })
    expect(c.haUrl).toBe('http://flag:8123')
  })

  it('env URL when no flag; strips trailing slash', () => {
    const c = resolveConfigNoToken({ homeDir: home, env: { CASITA_HA_URL: 'http://env:8123/' } })
    expect(c.haUrl).toBe('http://env:8123')
  })

  it('reads ha_url + ttl from config.yaml', () => {
    writeFileSync(join(home, 'config.yaml'), 'ha_url: http://file:8123\ncatalog_ttl_s: 60\n')
    const c = resolveConfigNoToken({ homeDir: home, env: {} })
    expect(c.haUrl).toBe('http://file:8123')
    expect(c.catalogTtlS).toBe(60)
  })

  it('throws CONFIG_MISSING when no URL anywhere', () => {
    expect(() => resolveConfigNoToken({ homeDir: home, env: {} })).toThrow(CasitaError)
  })

  it('resolves token from env', () => {
    const c = resolveConfig({
      homeDir: home,
      env: { CASITA_HA_URL: 'http://ha', CASITA_HA_TOKEN: 'tok' },
    })
    expect(c.token).toBe('tok')
  })

  it('admin token: resolves from the default env, distinct from the standard token', () => {
    const c = resolveConfig({
      homeDir: home,
      env: { CASITA_HA_URL: 'http://ha', CASITA_HA_TOKEN: 'tok', CASITA_HA_ADMIN_TOKEN: 'admin' },
    })
    expect(c.token).toBe('tok')
    expect(c.adminToken).toBe('admin')
  })

  it('admin token: honors admin_token_env indirection', () => {
    writeFileSync(
      join(home, 'config.yaml'),
      'ha_url: http://ha\nadmin_token_env: HOME_ASSISTANT_ADMIN_TOKEN\n',
    )
    const c = resolveConfig({
      homeDir: home,
      env: { CASITA_HA_TOKEN: 'tok', HOME_ASSISTANT_ADMIN_TOKEN: 'admin' },
    })
    expect(c.adminToken).toBe('admin')
  })

  it('admin token: undefined when unset — NO silent fallback to the standard token in config', () => {
    // The `adminToken ?? token` fallback is applied at the refresh seam
    // (runtime.ts), NOT here, so the resolved config faithfully reports that no
    // dedicated admin token exists.
    const c = resolveConfig({
      homeDir: home,
      env: { CASITA_HA_URL: 'http://ha', CASITA_HA_TOKEN: 'tok' },
    })
    expect(c.adminToken).toBeUndefined()
  })

  it('tryResolveAdminToken reports presence + env name without throwing', () => {
    const set = tryResolveAdminToken({ homeDir: home, env: { CASITA_HA_ADMIN_TOKEN: 'admin' } })
    expect(set).toEqual({ adminToken: 'admin', adminTokenEnvName: 'CASITA_HA_ADMIN_TOKEN' })
    const unset = tryResolveAdminToken({ homeDir: home, env: {} })
    expect(unset.adminToken).toBeUndefined()
    expect(unset.adminTokenEnvName).toBe('CASITA_HA_ADMIN_TOKEN')
  })

  it('an INVALID policy block fails CLOSED for reads (deny-all) + records the error', () => {
    // A present-but-broken policy must not silently widen read access to
    // exposure-only — it denies everything until fixed (MEDIUM-3).
    writeFileSync(
      join(home, 'config.yaml'),
      'ha_url: http://ha\npolicy:\n  read:\n    bogus_key: true\n',
    )
    const c = resolveConfigNoToken({ homeDir: home, env: {} })
    expect(c.policyError).toBeTruthy()
    expect(isReadAllowed({ exposed: true, entityId: 'light.kitchen', policy: c.policy })).toBe(
      false,
    )
    expect(c.policy.write.allowPrefixes).toEqual([]) // writes stay disabled too
  })

  it('an ABSENT policy block stays exposure-gated (reads allowed, no error)', () => {
    writeFileSync(join(home, 'config.yaml'), 'ha_url: http://ha\n')
    const c = resolveConfigNoToken({ homeDir: home, env: {} })
    expect(c.policyError).toBeUndefined()
    expect(isReadAllowed({ exposed: true, entityId: 'light.kitchen', policy: c.policy })).toBe(true)
  })

  it('a config.yaml that is not valid YAML fails CLOSED, even with the URL from env', () => {
    // One stray character must not turn "camera is read-denied" into "no policy".
    writeFileSync(join(home, 'config.yaml'), 'policy:\n  read:\n    deny_domains: [camera\n')
    const c = resolveConfigNoToken({ homeDir: home, env: { CASITA_HA_URL: 'http://env:8123' } })
    expect(c.haUrl).toBe('http://env:8123')
    expect(c.policyError).toMatch(/not valid YAML/)
    expect(isReadAllowed({ exposed: true, entityId: 'light.kitchen', policy: c.policy })).toBe(
      false,
    )
    expect(c.policy.write.allowPrefixes).toEqual([])
  })

  it('a config.yaml that is not a mapping fails CLOSED', () => {
    writeFileSync(join(home, 'config.yaml'), '- ha_url: http://ha\n')
    const c = resolveConfigNoToken({ homeDir: home, env: { CASITA_HA_URL: 'http://env:8123' } })
    expect(c.policyError).toMatch(/must be a mapping/)
    expect(isReadAllowed({ exposed: true, entityId: 'light.kitchen', policy: c.policy })).toBe(
      false,
    )
  })

  it('a config.yaml that exists but cannot be read fails CLOSED', () => {
    mkdirSync(join(home, 'config.yaml')) // a directory where the file should be: EISDIR
    const c = resolveConfigNoToken({ homeDir: home, env: { CASITA_HA_URL: 'http://env:8123' } })
    expect(c.policyError).toMatch(/could not be read/)
    expect(isReadAllowed({ exposed: true, entityId: 'light.kitchen', policy: c.policy })).toBe(
      false,
    )
  })

  it('no config.yaml, or an empty one, is not an error (env can drive the CLI)', () => {
    const env = { CASITA_HA_URL: 'http://env:8123' }
    const absent = resolveConfigNoToken({ homeDir: home, env })
    writeFileSync(join(home, 'config.yaml'), '# nothing set yet\n')
    const empty = resolveConfigNoToken({ homeDir: home, env })
    for (const c of [absent, empty]) {
      expect(c.policyError).toBeUndefined()
      expect(isReadAllowed({ exposed: true, entityId: 'light.kitchen', policy: c.policy })).toBe(
        true,
      )
    }
  })

  it('honors token_env indirection from config.yaml', () => {
    writeFileSync(join(home, 'config.yaml'), 'token_env: MY_HA_TOKEN\n')
    const c = resolveConfig({
      homeDir: home,
      env: { CASITA_HA_URL: 'http://ha', MY_HA_TOKEN: 'secret' },
    })
    expect(c.token).toBe('secret')
  })

  it('throws TOKEN_MISSING when token absent', () => {
    expect(() => resolveConfig({ homeDir: home, env: { CASITA_HA_URL: 'http://ha' } })).toThrow(
      CasitaError,
    )
  })
})
