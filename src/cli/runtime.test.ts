import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EMPTY_POLICY } from '../core/policy.js'
import { buildRuntime } from './runtime.js'

describe('buildRuntime', () => {
  let tmp: string
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'casita-rt-'))
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  it('creates the home directory on first DB use (env-only setup, no `casita init`)', () => {
    const homeDir = join(tmp, 'never', 'created')
    const rt = buildRuntime(
      {},
      {
        config: {
          haUrl: 'http://ha',
          token: 't',
          homeDir,
          contextPath: join(homeDir, 'context.yaml'),
          catalogTtlS: 3600,
          stateTtlS: 30,
          policy: EMPTY_POLICY,
        },
      },
    )
    expect(existsSync(homeDir)).toBe(false) // nothing touched until a command needs the DB
    rt.db()
    expect(existsSync(join(homeDir, 'casita.db'))).toBe(true)
    rt.close()
  })
})
