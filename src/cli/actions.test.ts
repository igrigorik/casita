import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCatalog } from '../core/catalog.js'
import { openDb } from '../core/db.js'
import type { HaRegistrySnapshot } from '../core/ha-ws.js'
import type { Policy } from '../core/policy.js'
import { CasitaError } from '../lib/errors.js'
import type { Catalog, LiveState } from '../lib/types.js'
import { runActions, runDo } from './actions.js'
import type { Runtime } from './runtime.js'

const snapshot: HaRegistrySnapshot = {
  areas: [],
  floors: [],
  devices: [],
  entities: [
    {
      entity_id: 'script.casita_goodnight',
      unique_id: 'casita_goodnight',
      area_id: null,
      device_id: null,
      platform: 'script',
      entity_category: null,
      name: 'Casita Goodnight',
      hidden_by: null,
      disabled_by: null,
    },
    {
      entity_id: 'switch.backyard',
      area_id: null,
      device_id: null,
      platform: 'p',
      entity_category: null,
      name: null,
      hidden_by: null,
      disabled_by: null,
    },
    {
      // allowlisted + exists, but NOT exposed → NOT_EXPOSED / unexposed_candidate
      entity_id: 'script.casita_unexposed',
      unique_id: 'casita_unexposed',
      area_id: null,
      device_id: null,
      platform: 'script',
      entity_category: null,
      name: 'Casita Unexposed',
      hidden_by: null,
      disabled_by: null,
    },
  ],
  exposed: { 'script.casita_goodnight': true, 'switch.backyard': true },
}
const states = new Map<string, LiveState>([
  [
    'script.casita_goodnight',
    {
      state: 'off',
      last_changed: null,
      last_updated: null,
      last_reported: null,
      attributes: { friendly_name: 'Casita Goodnight' },
    },
  ],
  [
    'switch.backyard',
    { state: 'on', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'script.casita_unexposed',
    { state: 'off', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
])

// Writes enabled for the owner's script.casita_* scripts, with one name guard.
const POLICY: Policy = {
  read: { denyDomains: [], denyEntities: [] },
  write: { allowPrefixes: ['script.casita_'], denyDomains: [], denyEntities: ['*garage*'] },
}

/** Every audit record written under `home`, oldest first. */
function auditLog(home: string): Record<string, unknown>[] {
  const dir = join(home, 'audit')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .sort()
    .flatMap((f) => readFileSync(join(dir, f), 'utf-8').split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

interface Fakes {
  policy?: Policy
  callService?: (...a: unknown[]) => Promise<unknown>
  services?: () => Promise<unknown>
  /** What Home Assistant says NOW. The cached catalog `ensure()` serves is built from
   *  the module-level `snapshot`, so a test can make the two disagree. */
  fetchSnapshot?: () => Promise<HaRegistrySnapshot>
}

function fakeRuntime(home: string, fakes: Fakes = {}): Runtime {
  const callService = fakes.callService ?? vi.fn(async () => ({ ok: true }))
  const catalog: Catalog = buildCatalog({
    snapshot,
    states,
    haUrl: 'http://ha',
    ttlS: 3600,
  })
  const rest = {
    states: async () => states,
    state: async (id: string) => states.get(id) ?? null,
    history: async () => [],
    logbook: async () => [],
    services:
      fakes.services ??
      (async () => [
        {
          domain: 'script',
          services: {
            casita_goodnight: {
              description: 'Run goodnight',
              fields: { dim: { description: 'Brightness percent' } },
            },
            casita_unexposed: { description: 'Not exposed', fields: {} },
          },
        },
      ]),
    callService,
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any
  const db = openDb() // write commands don't query it; provided for interface parity
  return {
    config: {
      haUrl: 'http://ha',
      token: 't',
      homeDir: home,
      contextPath: join(home, 'context.yaml'),
      catalogTtlS: 3600,
      stateTtlS: 30,
      policy: fakes.policy ?? POLICY,
    },
    policy: fakes.policy ?? POLICY,
    rest,
    fetchSnapshot: fakes.fetchSnapshot ?? (async () => snapshot),
    fetchStats: async () => ({ meta: new Map(), windows: [new Map()] }),
    db: () => db,
    states: async () => states,
    stateInfo: () => null,
    ensure: async () => ({ catalog, stale: false, refreshTriggered: false }),
    close: () => db.close(),
  }
}

describe('actions', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('lists script.casita_* with field schemas', async () => {
    const env = (await runActions(fakeRuntime(home))) as {
      result: { count: number; actions: { action: string; description: unknown }[] }
    }
    expect(env.result.count).toBe(1)
    expect(env.result.actions[0]?.action).toBe('script.casita_goodnight')
    expect(env.result.actions[0]?.description).toBe('Run goodnight')
  })

  it('with writes off, lists nothing and reads nothing from Home Assistant', async () => {
    const fetchSnapshot = vi.fn(async () => snapshot)
    const services = vi.fn(async () => [])
    const off: Policy = { ...POLICY, write: { ...POLICY.write, allowPrefixes: [] } }
    const env = (await runActions(fakeRuntime(home, { policy: off, fetchSnapshot, services }))) as {
      result: unknown
    }
    expect(env.result).toEqual({ count: 0, actions: [], unexposed_candidates: [] })
    expect(fetchSnapshot).not.toHaveBeenCalled()
    expect(services).not.toHaveBeenCalled()
  })

  it('an unexposed script with no service is not offered as a candidate', async () => {
    // Exposing it would not make it runnable: Home Assistant has no service for it
    // (disabled, or it failed to load).
    const services = async () => [
      { domain: 'script', services: { casita_goodnight: { fields: {} } } }, // no casita_unexposed
    ]
    const env = (await runActions(fakeRuntime(home, { services }))) as {
      result: { actions: { action: string }[]; unexposed_candidates: string[] }
    }
    expect(env.result.actions.map((a) => a.action)).toEqual(['script.casita_goodnight'])
    expect(env.result.unexposed_candidates).toEqual([])
  })

  it('does not list a script the registry is ambiguous about', async () => {
    const twice = { ...snapshot, entities: [...snapshot.entities, { ...snapshot.entities[0] }] }
    const env = (await runActions(
      fakeRuntime(home, { fetchSnapshot: async () => twice as HaRegistrySnapshot }),
    )) as { result: { actions: unknown[] } }
    expect(env.result.actions).toEqual([])
  })

  it('surfaces allowlisted-but-unexposed scripts as unexposed_candidates', async () => {
    const env = (await runActions(fakeRuntime(home))) as {
      result: { count: number; unexposed_candidates: string[] }
    }
    expect(env.result.count).toBe(1) // only the exposed one is callable
    expect(env.result.unexposed_candidates).toContain('script.casita_unexposed')
  })

  it('refuses an allowlisted, existing, but UNEXPOSED script (NOT_EXPOSED)', async () => {
    await expect(
      runDo(fakeRuntime(home), { script: 'casita_unexposed', dryRun: true }),
    ).rejects.toMatchObject({ code: 'NOT_EXPOSED' })
  })

  it('denies a non-allowlisted target (WRITE_NOT_ALLOWED) with an honest echo', async () => {
    // A fully-qualified non-script id passes through verbatim: the denial must
    // say "switch.backyard", never the nonsensical "script.switch.backyard".
    let err: CasitaError | undefined
    try {
      await runDo(fakeRuntime(home), { script: 'switch.backyard', dryRun: true })
    } catch (e) {
      err = e as CasitaError
    }
    expect(err?.code).toBe('WRITE_NOT_ALLOWED')
    expect(err?.message).toContain('switch.backyard')
    expect(err?.message).not.toContain('script.switch.backyard')
  })

  it('refuses a casita script whose name matches a deny rule (WRITE_DENIED)', async () => {
    // `run` normalizes to script.*; script.casita_garage_open matches the
    // *garage* deny glob and is refused before the allowlist check.
    await expect(
      runDo(fakeRuntime(home), { script: 'casita_garage_open', dryRun: true }),
    ).rejects.toMatchObject({
      code: 'WRITE_DENIED',
    })
  })

  it('errors on allowlisted-but-nonexistent script (SCRIPT_UNKNOWN)', async () => {
    await expect(
      runDo(fakeRuntime(home), { script: 'casita_does_not_exist', dryRun: true }),
    ).rejects.toMatchObject({
      code: 'SCRIPT_UNKNOWN',
    })
  })

  it('dry-run previews without firing and writes an audit record', async () => {
    const callService = vi.fn(async () => ({}))
    const res = await runDo(fakeRuntime(home, { callService }), {
      script: 'casita_goodnight',
      dryRun: true,
    })
    expect(res.result.dry_run).toBe(true)
    expect(res.result.fired).toBe(false)
    expect(res.preview.service).toBe('script.casita_goodnight')
    expect(callService).not.toHaveBeenCalled()
    expect(auditLog(home)).toMatchObject([
      { event: 'preview', script: 'script.casita_goodnight', audit_id: res.audit_id },
    ])
  })

  it('execute fires the service and reports the outcome', async () => {
    const callService = vi.fn(async () => [])
    const res = await runDo(fakeRuntime(home, { callService }), {
      script: 'casita_goodnight',
      dryRun: false,
    })
    expect(res.result).toEqual({ dry_run: false, fired: true, outcome: 'completed', changed: [] })
    expect(callService).toHaveBeenCalledOnce()
    expect(callService.mock.calls[0]?.slice(0, 3)).toEqual(['script', 'casita_goodnight', {}])
  })

  it('normalizes script. prefix and passes input as variables', async () => {
    const callService = vi.fn(async () => [])
    await runDo(fakeRuntime(home, { callService }), {
      script: 'script.casita_goodnight',
      input: '{"dim": 10}',
      set: ['/dim=30'],
      dryRun: false,
    })
    expect(callService.mock.calls[0]?.slice(0, 3)).toEqual([
      'script',
      'casita_goodnight',
      { dim: 30 },
    ])
  })
})

describe('run: a fire is on record before it is sent, and its outcome is never guessed', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('writes the dispatching record before the call, then the outcome', async () => {
    let seenAtCall: Record<string, unknown>[] = []
    const callService = vi.fn(async () => {
      seenAtCall = auditLog(home)
      return []
    })
    const res = await runDo(fakeRuntime(home, { callService }), {
      script: 'casita_goodnight',
      set: ['/dim=30'],
      dryRun: false,
    })
    expect(seenAtCall).toMatchObject([
      {
        event: 'dispatching',
        audit_id: res.audit_id,
        script: 'script.casita_goodnight',
        service: 'script.casita_goodnight',
        data: { dim: 30 },
      },
    ])
    expect(auditLog(home).map((r) => r.event)).toEqual(['dispatching', 'completed'])
  })

  it('a preview is still shown when it cannot be recorded', async () => {
    // Nothing is sent by a preview, so an unwritable log is no reason to withhold it.
    writeFileSync(join(home, 'audit'), 'a file where the audit directory should be')
    const callService = vi.fn(async () => [])
    const res = await runDo(fakeRuntime(home, { callService }), {
      script: 'casita_goodnight',
      dryRun: true,
    })
    expect(res.result).toEqual({ dry_run: true, fired: false })
    expect(callService).not.toHaveBeenCalled()
  })

  it('does not send when the fire cannot be put on record', async () => {
    writeFileSync(join(home, 'audit'), 'a file where the audit directory should be')
    const callService = vi.fn(async () => [])
    await expect(
      runDo(fakeRuntime(home, { callService }), { script: 'casita_goodnight', dryRun: false }),
    ).rejects.toMatchObject({ code: 'AUDIT_FAILED', message: /was NOT sent/ })
    expect(callService).not.toHaveBeenCalled()
  })

  it('waits for the script with the run timeout, not the read timeout', async () => {
    const callService = vi.fn(async (..._args: unknown[]): Promise<unknown> => [])
    await runDo(fakeRuntime(home, { callService }), { script: 'casita_goodnight', dryRun: false })
    expect(callService.mock.calls[0]?.[3]).toEqual({ timeoutMs: 60_000 })
  })

  const failures: [string, CasitaError][] = [
    [
      'no answer in time',
      new CasitaError(
        'HA_UNREACHABLE',
        'Home Assistant at http://ha gave no complete response within 60000 ms',
        { retryable: true },
      ),
    ],
    [
      'HTTP 500',
      new CasitaError('HA_ERROR', 'HA /api/services/script/x returned HTTP 500', {
        retryable: true,
      }),
    ],
    ['HTTP 400', new CasitaError('HA_ERROR', 'HA /api/services/script/x returned HTTP 400')],
  ]
  for (const [what, failure] of failures) {
    it(`${what} after sending is outcome-unknown and never retryable`, async () => {
      const callService = vi.fn(async () => {
        throw failure
      })
      let err: CasitaError | undefined
      try {
        await runDo(fakeRuntime(home, { callService }), {
          script: 'casita_goodnight',
          dryRun: false,
        })
      } catch (e) {
        err = e as CasitaError
      }
      expect(err?.code).toBe('RUN_OUTCOME_UNKNOWN')
      expect(err?.retryable).toBe(false)
      expect(err?.message).toContain(failure.message) // the underlying cause is kept
      expect(err?.message).toMatch(/may have run/)
      // Home Assistant's REST API can answer a failed script with no reason at all. The
      // reason is in the script's trace, which casita does not read (it is admin-only), so
      // the message says where it is. The instruction not to resend stays the last word.
      expect(err?.message).toMatch(/script's trace in Home Assistant .* which casita cannot read/)
      expect(err?.message).toMatch(/before sending it again\.$/)
      expect(callService).toHaveBeenCalledOnce()
      expect(auditLog(home).map((r) => r.event)).toEqual(['dispatching', 'outcome_unknown'])
    })
  }

  it('a failure that is not an Error object is still outcome-unknown', async () => {
    for (const thrown of [undefined, null, 'boom', 7]) {
      rmSync(join(home, 'audit'), { recursive: true, force: true })
      const callService = vi.fn(async () => {
        throw thrown
      })
      await expect(
        runDo(fakeRuntime(home, { callService }), { script: 'casita_goodnight', dryRun: false }),
        String(thrown),
      ).rejects.toMatchObject({ code: 'RUN_OUTCOME_UNKNOWN', retryable: false })
      expect(auditLog(home).map((r) => r.event)).toEqual(['dispatching', 'outcome_unknown'])
    }
  })

  it('a failure BEFORE sending keeps its own code and stays retryable', async () => {
    const callService = vi.fn(async () => [])
    const fetchSnapshot = async () => {
      throw new CasitaError('HA_UNREACHABLE', 'WS timed out', { retryable: true })
    }
    await expect(
      runDo(fakeRuntime(home, { callService, fetchSnapshot }), {
        script: 'casita_goodnight',
        dryRun: false,
      }),
    ).rejects.toMatchObject({ code: 'HA_UNREACHABLE', retryable: true })
    expect(callService).not.toHaveBeenCalled()
  })

  it('a completed fire is delivered even if its outcome cannot be recorded', async () => {
    const callService = vi.fn(async () => {
      // The audit log becomes unwritable while the script runs.
      rmSync(join(home, 'audit'), { recursive: true, force: true })
      writeFileSync(join(home, 'audit'), 'not a directory')
      return []
    })
    const res = await runDo(fakeRuntime(home, { callService }), {
      script: 'casita_goodnight',
      dryRun: false,
    })
    expect(res.result).toMatchObject({ fired: true, outcome: 'completed' })
  })
})

describe('run: what a fire reports back', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const fire = (response: unknown, policy?: Policy) =>
    runDo(
      fakeRuntime(home, {
        callService: vi.fn(async () => response),
        ...(policy ? { policy } : {}),
      }),
      {
        script: 'casita_goodnight',
        dryRun: false,
      },
    )

  it('lists only readable entities, as id + last state', async () => {
    // Home Assistant answers with the full state of everything the script touched.
    const res = await fire([
      { entity_id: 'switch.backyard', state: 'on', attributes: { secret: 'x' } },
      { entity_id: 'script.casita_unexposed', state: 'on', attributes: {} }, // not exposed
      { entity_id: 'lock.never_seen', state: 'unlocked', attributes: { code: '1234' } }, // unknown
      { entity_id: 'switch.backyard', state: 'off', attributes: { secret: 'y' } },
    ])
    expect(res.result).toMatchObject({ changed: [{ entity_id: 'switch.backyard', state: 'off' }] })
    expect(JSON.stringify(res)).not.toMatch(/secret|1234|unlocked|casita_unexposed/)
    expect(JSON.stringify(auditLog(home))).not.toMatch(/secret|1234|unlocked/)
  })

  it('leaves out the script that was run, and only that one', async () => {
    // Found on a real Home Assistant: its answer always includes the script's own entity
    // (back to "off" once it has finished), so every result listed the script as a change.
    // A script that the script called is an effect, and stays.
    const live: HaRegistrySnapshot = {
      ...snapshot,
      exposed: { ...snapshot.exposed, 'script.casita_unexposed': true },
    }
    const res = await runDo(
      fakeRuntime(home, {
        fetchSnapshot: async () => live,
        callService: vi.fn(async () => [
          { entity_id: 'script.casita_goodnight', state: 'on' },
          { entity_id: 'script.casita_unexposed', state: 'off' },
          { entity_id: 'switch.backyard', state: 'off' },
          { entity_id: 'script.casita_goodnight', state: 'off' },
        ]),
      }),
      { script: 'casita_goodnight', dryRun: false },
    )
    const expected = [
      { entity_id: 'script.casita_unexposed', state: 'off' },
      { entity_id: 'switch.backyard', state: 'off' },
    ]
    expect(res.result).toMatchObject({ changed: expected })
    expect(auditLog(home).at(-1)).toMatchObject({ event: 'completed', changed: expected })
  })

  it('honors a policy read-deny, not just exposure', async () => {
    const res = await fire([{ entity_id: 'switch.backyard', state: 'on' }], {
      ...POLICY,
      read: { denyDomains: ['switch'], denyEntities: [] },
    })
    expect(res.result).toMatchObject({ changed: [] })
  })

  it('a failure working out what changed does not turn a completed fire into an error', async () => {
    // A Policy built in code can carry a value the config parser would reject; matching
    // against it throws. The script has already run by then.
    const broken = { ...POLICY, read: { denyDomains: [], denyEntities: [null as never] } }
    const res = await fire([{ entity_id: 'switch.backyard', state: 'on' }], broken)
    expect(res.result).toEqual({ dry_run: false, fired: true, outcome: 'completed', changed: [] })
    expect(auditLog(home).map((r) => r.event)).toEqual(['dispatching', 'completed'])
  })

  it('tolerates an answer that is not a list of states', async () => {
    for (const response of [null, {}, 'ok', [null, 7, { entity_id: 5 }, { state: 'on' }]]) {
      expect((await fire(response)).result).toMatchObject({ outcome: 'completed', changed: [] })
    }
  })
})

describe('run: every refused attempt is on record', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const attempts: [string, Partial<Parameters<typeof runDo>[1]> & { script: string }, string][] = [
    ['not a script', { script: 'switch.backyard' }, 'WRITE_NOT_ALLOWED'],
    ['deny rule', { script: 'casita_garage_open' }, 'WRITE_DENIED'],
    ['unknown script', { script: 'casita_does_not_exist' }, 'SCRIPT_UNKNOWN'],
    ['not exposed', { script: 'casita_unexposed' }, 'NOT_EXPOSED'],
    [
      'undeclared field',
      { script: 'casita_goodnight', set: ['/entity_id=lock.x'] },
      'INVALID_INPUT',
    ],
    ['malformed input', { script: 'casita_goodnight', input: '[1,2]' }, 'INVALID_INPUT'],
  ]
  for (const [what, args, code] of attempts) {
    it(`${what}: recorded with its code, for preview and execute`, async () => {
      for (const dryRun of [true, false]) {
        await expect(runDo(fakeRuntime(home), { ...args, dryRun })).rejects.toMatchObject({ code })
      }
      const log = auditLog(home)
      expect(log).toHaveLength(2)
      for (const record of log) {
        expect(record).toMatchObject({ event: 'refused', code, requested: args.script })
        expect(typeof record.reason).toBe('string')
      }
    })
  }

  it('records what was typed, and bounds how much of it', async () => {
    const huge = 'x'.repeat(50_000)
    await expect(
      runDo(fakeRuntime(home), {
        script: `switch.${huge}`,
        input: `{"a":"${huge}"}`,
        set: Array.from({ length: 500 }, (_, i) => `/f${i}=${huge}`),
        dryRun: false,
      }),
    ).rejects.toMatchObject({ code: 'WRITE_NOT_ALLOWED' })
    const file = readFileSync(
      join(home, 'audit', `${new Date().toISOString().slice(0, 7)}.ndjson`),
      'utf-8',
    )
    expect(file.length).toBeLessThan(10_000)
    expect(JSON.parse(file)).toMatchObject({ event: 'refused', set: expect.any(Array) })
  })

  it('a refusal is still returned when it cannot be recorded', async () => {
    writeFileSync(join(home, 'audit'), 'a file where the audit directory should be')
    await expect(
      runDo(fakeRuntime(home), { script: 'switch.backyard', dryRun: false }),
    ).rejects.toMatchObject({ code: 'WRITE_NOT_ALLOWED' })
  })
})

describe('run: decides on what Home Assistant says now, not on the cached catalog', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const exposing = (exposed: HaRegistrySnapshot['exposed']) =>
    vi.fn(async () => ({ ...snapshot, exposed }))

  it('refuses a script un-exposed since the catalog was cached, on preview and on execute', async () => {
    for (const dryRun of [true, false]) {
      const callService = vi.fn(async () => ({}))
      const fetchSnapshot = exposing({ 'switch.backyard': true }) // goodnight no longer exposed
      await expect(
        runDo(fakeRuntime(home, { callService, fetchSnapshot }), {
          script: 'casita_goodnight',
          dryRun,
        }),
      ).rejects.toMatchObject({ code: 'NOT_EXPOSED' })
      expect(callService).not.toHaveBeenCalled()
    }
  })

  it('fires a script exposed since the catalog was cached', async () => {
    const callService = vi.fn(async () => ({}))
    const res = await runDo(
      fakeRuntime(home, {
        callService,
        fetchSnapshot: exposing({ 'script.casita_unexposed': true }),
      }),
      { script: 'casita_unexposed', dryRun: false },
    )
    expect(res.result.fired).toBe(true)
    expect(callService).toHaveBeenCalledOnce()
    expect(callService.mock.calls[0]?.slice(0, 3)).toEqual(['script', 'casita_unexposed', {}])
  })

  it('refuses to run when the registry cannot be read', async () => {
    const callService = vi.fn(async () => ({}))
    const fetchSnapshot = vi.fn(async () => {
      throw new Error('registry unreachable')
    })
    await expect(
      runDo(fakeRuntime(home, { callService, fetchSnapshot }), {
        script: 'casita_goodnight',
        dryRun: false,
      }),
    ).rejects.toThrow('registry unreachable')
    expect(callService).not.toHaveBeenCalled()
  })

  it('actions lists what Home Assistant exposes now', async () => {
    const env = (await runActions(
      fakeRuntime(home, { fetchSnapshot: exposing({ 'script.casita_unexposed': true }) }),
    )) as { result: { actions: { action: string }[]; unexposed_candidates: string[] } }
    expect(env.result.actions.map((a) => a.action)).toEqual(['script.casita_unexposed'])
    expect(env.result.unexposed_candidates).toEqual(['script.casita_goodnight'])
  })
})

describe('run: the script that runs is the script that was checked', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const entry = (entity_id: string, unique_id: string | null) => ({
    entity_id,
    unique_id,
    area_id: null,
    device_id: null,
    platform: 'script',
    entity_category: null,
    name: null,
    hidden_by: null,
    disabled_by: null,
  })
  const world = (
    entities: ReturnType<typeof entry>[],
    exposed: string[],
    services: string[],
  ): Fakes => ({
    fetchSnapshot: async () => ({
      ...snapshot,
      entities,
      exposed: Object.fromEntries(exposed.map((id) => [id, true])),
    }),
    services: async () => [
      { domain: 'script', services: Object.fromEntries(services.map((n) => [n, { fields: {} }])) },
    ],
  })

  it('calls the service registered for the entity, not one named after its entity id', async () => {
    // Home Assistant registers a script's service under its key in the scripts config and
    // keeps it there when the entity is renamed. Here "evening_scene" was renamed to
    // script.casita_lights, and a different, unexposed script owns the service name
    // "casita_lights".
    const callService = vi.fn(async () => ({}))
    const res = await runDo(
      fakeRuntime(home, {
        callService,
        ...world(
          [
            entry('script.casita_lights', 'evening_scene'),
            entry('script.front_door_unlock', 'casita_lights'),
          ],
          ['script.casita_lights'],
          ['evening_scene', 'casita_lights'],
        ),
      }),
      { script: 'casita_lights', dryRun: false },
    )
    expect(callService).toHaveBeenCalledOnce()
    expect(callService.mock.calls[0]?.slice(0, 3)).toEqual(['script', 'evening_scene', {}])
    expect(res.preview.service).toBe('script.evening_scene')
    expect(res.policy.matched_script).toBe('script.casita_lights')
  })

  it('refuses to guess when the registry does not name exactly one script', async () => {
    // The registry is the only link between the entity that was checked and the service
    // that runs. A healthy Home Assistant never returns these; if one does, refuse.
    const ambiguous: [string, ReturnType<typeof entry>[]][] = [
      [
        'two entries for one entity id',
        [
          entry('script.casita_lights', 'other_script'),
          entry('script.casita_lights', 'evening_scene'),
        ],
      ],
      [
        'two scripts claiming one service',
        [
          entry('script.casita_lights', 'evening_scene'),
          entry('script.front_door_unlock', 'evening_scene'),
        ],
      ],
    ]
    for (const [what, entities] of ambiguous) {
      for (const dryRun of [true, false]) {
        const callService = vi.fn(async () => ({}))
        await expect(
          runDo(
            fakeRuntime(home, {
              callService,
              ...world(entities, ['script.casita_lights'], ['evening_scene', 'other_script']),
            }),
            { script: 'casita_lights', dryRun },
          ),
          what,
        ).rejects.toMatchObject({ code: 'HA_ERROR', message: /ambiguous/ })
        expect(callService).not.toHaveBeenCalled()
      }
    }
  })

  it('a service name shared with a non-script entity is not ambiguous', async () => {
    // Home Assistant keeps unique ids unique per (domain, platform, id): another domain
    // may reuse one, and that says nothing about which script a service runs.
    const callService = vi.fn(async () => ({}))
    const light = { ...entry('light.evening', 'evening_scene'), platform: 'hue' }
    await runDo(
      fakeRuntime(home, {
        callService,
        ...world(
          [entry('script.casita_lights', 'evening_scene'), light],
          ['script.casita_lights'],
          ['evening_scene'],
        ),
      }),
      { script: 'casita_lights', dryRun: false },
    )
    expect(callService).toHaveBeenCalledOnce()
  })

  it('refuses a script that has no service of its own', async () => {
    const cases: [string | null, string[]][] = [
      [null, ['casita_lights']], // registry gives no unique id
      ['', ['casita_lights']],
      ['evening_scene', ['casita_lights']], // its service is not registered (disabled / failed to load)
      ['__proto__', ['casita_lights']],
    ]
    for (const [uniqueId, services] of cases) {
      const callService = vi.fn(async () => ({}))
      await expect(
        runDo(
          fakeRuntime(home, {
            callService,
            ...world([entry('script.casita_lights', uniqueId)], ['script.casita_lights'], services),
          }),
          { script: 'casita_lights', dryRun: false },
        ),
        JSON.stringify(uniqueId),
      ).rejects.toMatchObject({ code: 'SCRIPT_UNKNOWN' })
      expect(callService).not.toHaveBeenCalled()
    }
  })
})

describe('run: what is typed is bounded', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const LIMIT = 16_384
  const auditBytes = () =>
    readdirSync(join(home, 'audit')).reduce(
      (n, f) => n + readFileSync(join(home, 'audit', f)).length,
      0,
    )

  it('refuses input over the limit, by --input or by --set, and sends nothing', async () => {
    const big = 'x'.repeat(LIMIT)
    const attempts = [
      { input: `{"dim":"${big}"}` },
      { set: [`/dim=${big}`] },
      { set: Array.from({ length: 200 }, () => `/dim=${'x'.repeat(100)}`) },
    ]
    for (const typed of attempts) {
      const callService = vi.fn(async () => [])
      const fetchSnapshot = vi.fn(async () => snapshot)
      await expect(
        runDo(fakeRuntime(home, { callService, fetchSnapshot }), {
          script: 'casita_goodnight',
          ...typed,
          dryRun: false,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: /limit is 16384/ })
      expect(callService).not.toHaveBeenCalled()
      expect(fetchSnapshot).not.toHaveBeenCalled() // refused before asking Home Assistant
    }
    // Three refusals of ~16 kB each, recorded in a few hundred bytes apiece.
    expect(auditBytes()).toBeLessThan(6_000)
  })

  it('accepts input just under the limit, and the audit record stays in proportion', async () => {
    const value = 'x'.repeat(LIMIT - 20)
    const res = await runDo(fakeRuntime(home), {
      script: 'casita_goodnight',
      input: `{"dim":"${value}"}`,
      dryRun: true,
    })
    expect(res.preview.data).toEqual({ dim: value })
    expect(auditBytes()).toBeLessThan(LIMIT + 1_000)
  })
})

describe('run: only the fields a script declares go through', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('refuses a variable the script does not declare, on preview and on execute', async () => {
    for (const dryRun of [true, false]) {
      const callService = vi.fn(async () => ({}))
      const attempt = runDo(fakeRuntime(home, { callService }), {
        script: 'casita_goodnight',
        input: '{"dim": 30, "entity_id": "lock.front_door", "service": "lock.unlock"}',
        dryRun,
      })
      await expect(attempt).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      await expect(attempt).rejects.toThrow(/"entity_id", "service".*Declared fields: "dim"/)
      expect(callService).not.toHaveBeenCalled()
    }
  })

  it('treats a field named like a builtin as undeclared, not as inherited', async () => {
    const callService = vi.fn(async () => ({}))
    for (const name of ['__proto__', 'constructor', 'toString']) {
      for (const typed of [{ input: `{"${name}": 1}` }, { set: [`/${name}=1`] }]) {
        await expect(
          runDo(fakeRuntime(home, { callService }), {
            script: 'casita_goodnight',
            ...typed,
            dryRun: false,
          }),
          `${name} via ${Object.keys(typed)[0]}`,
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      }
    }
    expect(callService).not.toHaveBeenCalled()
  })

  it('refuses to run when the service catalog cannot be read or does not list the script', async () => {
    const unknowable: (() => Promise<unknown>)[] = [
      async () => {
        throw new Error('HA down')
      },
      async () => [], // no script domain at all
      async () => [{ domain: 'script', services: {} }], // this script not listed
      // not the shape Home Assistant documents: refuse, don't guess
      async () => ({}),
      async () => [null],
      async () => [{ domain: 'script', services: ['casita_goodnight'] }],
      async () => [{ domain: 'script', services: null }],
    ]
    for (const services of unknowable) {
      for (const input of [undefined, '{"dim": 30}']) {
        const callService = vi.fn(async () => ({}))
        await expect(
          runDo(fakeRuntime(home, { callService, services }), {
            script: 'casita_goodnight',
            ...(input ? { input } : {}),
            dryRun: false,
          }),
        ).rejects.toThrow()
        expect(callService).not.toHaveBeenCalled()
      }
    }
  })

  it('treats a field list that is not a mapping as no fields', async () => {
    // An array has own keys "0" and "length"; neither may count as a declared field.
    const services = async () => [
      { domain: 'script', services: { casita_goodnight: { fields: ['dim'] } } },
    ]
    for (const input of ['{"0": 1}', '{"length": 1}', '{"dim": 1}']) {
      const callService = vi.fn(async () => [])
      await expect(
        runDo(fakeRuntime(home, { callService, services }), {
          script: 'casita_goodnight',
          input,
          dryRun: false,
        }),
        input,
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      expect(callService).not.toHaveBeenCalled()
    }
  })

  it('a script that declares no fields accepts no input', async () => {
    const services = async () => [
      { domain: 'script', services: { casita_goodnight: { description: 'x' } } },
    ]
    await expect(
      runDo(fakeRuntime(home, { services }), {
        script: 'casita_goodnight',
        input: '{"dim": 30}',
        dryRun: true,
      }),
    ).rejects.toThrow(/Declared fields: \(none\)/)
  })
})

// Found on a real Home Assistant: a script run without a field it marks required was
// sent, started, and failed at the step that needed the value. Home Assistant does not
// enforce `required`, so a longer script runs its earlier steps first.
describe('run: a field the script marks required must be given', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-act-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const services = async () => [
    {
      domain: 'script',
      services: {
        casita_goodnight: {
          fields: {
            level: { required: true, selector: { number: { min: 0, max: 100 } } },
            room: { required: true },
            note: { description: 'optional: no required key' },
            fade: { required: false },
          },
        },
      },
    },
  ]

  it('refuses on preview and on execute, names what is missing, and sends nothing', async () => {
    for (const dryRun of [true, false]) {
      rmSync(join(home, 'audit'), { recursive: true, force: true })
      const callService = vi.fn(async () => [])
      const attempt = runDo(fakeRuntime(home, { callService, services }), {
        script: 'casita_goodnight',
        input: '{"level": 5}',
        dryRun,
      })
      await expect(attempt).rejects.toMatchObject({ code: 'INVALID_INPUT', retryable: false })
      await expect(attempt).rejects.toThrow(/needs a value for "room"\. Nothing was sent\./)
      expect(callService).not.toHaveBeenCalled()
      expect(auditLog(home).map((r) => r.event)).toEqual(['refused'])
    }
  })

  it('names every missing field when no input is given at all', async () => {
    const callService = vi.fn(async () => [])
    await expect(
      runDo(fakeRuntime(home, { callService, services }), {
        script: 'casita_goodnight',
        dryRun: false,
      }),
    ).rejects.toThrow(/needs a value for "level", "room"\./)
    expect(callService).not.toHaveBeenCalled()
  })

  it('null is not a value, by --input or by --set', async () => {
    const callService = vi.fn(async () => [])
    for (const typed of [
      { input: '{"level": null, "room": "den"}' },
      { set: ['/level=null', '/room=den'] },
    ]) {
      await expect(
        runDo(fakeRuntime(home, { callService, services }), {
          script: 'casita_goodnight',
          ...typed,
          dryRun: false,
        }),
        Object.keys(typed)[0],
      ).rejects.toThrow(/needs a value for "level"\./)
    }
    expect(callService).not.toHaveBeenCalled()
  })

  it('runs once every required field has a value; 0 and "" are values, optional fields may be left out', async () => {
    const callService = vi.fn(async (..._args: unknown[]): Promise<unknown> => [])
    const res = await runDo(fakeRuntime(home, { callService, services }), {
      script: 'casita_goodnight',
      input: '{"level": 0, "room": ""}',
      dryRun: false,
    })
    expect(res.result).toMatchObject({ fired: true, outcome: 'completed' })
    expect(callService.mock.calls[0]?.[2]).toEqual({ level: 0, room: '' })
  })

  it('a required field named like a builtin is not given by inheritance', async () => {
    const builtin = async () => [
      {
        domain: 'script',
        services: { casita_goodnight: { fields: { toString: { required: true } } } },
      },
    ]
    const callService = vi.fn(async () => [])
    await expect(
      runDo(fakeRuntime(home, { callService, services: builtin }), {
        script: 'casita_goodnight',
        dryRun: false,
      }),
    ).rejects.toThrow(/needs a value for "toString"\./)
    expect(callService).not.toHaveBeenCalled()
  })

  it('only `required: true` makes a field required', async () => {
    // What Home Assistant sends is a boolean. Anything else is not read as a requirement.
    const loose = async () => [
      {
        domain: 'script',
        services: {
          casita_goodnight: {
            fields: { a: { required: 'true' }, b: { required: 1 }, c: null, d: 'x', e: {} },
          },
        },
      },
    ]
    const callService = vi.fn(async () => [])
    const res = await runDo(fakeRuntime(home, { callService, services: loose }), {
      script: 'casita_goodnight',
      dryRun: false,
    })
    expect(res.result).toMatchObject({ fired: true })
  })
})
