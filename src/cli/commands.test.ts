import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildCatalog, dbPath } from '../core/catalog.js'
import { buildDb, openDb } from '../core/db.js'
import type { HaRest } from '../core/ha-rest.js'
import type { HaRegistrySnapshot } from '../core/ha-ws.js'
import { EMPTY_POLICY, STARTER_POLICY } from '../core/policy.js'
import { CasitaError } from '../lib/errors.js'
import type { Catalog, LiveState } from '../lib/types.js'
import {
  runArea,
  runDoctor,
  runFind,
  runInit,
  runLog,
  runOverview,
  runState,
  runStats,
  runViewCmd,
} from './commands.js'
import { buildRuntime, type Runtime } from './runtime.js'

const snapshot: HaRegistrySnapshot = {
  areas: [{ area_id: 'garage', name: 'Garage', floor_id: null }],
  floors: [],
  devices: [],
  entities: [
    {
      entity_id: 'sensor.batt',
      area_id: 'garage',
      device_id: null,
      platform: 'p',
      entity_category: null,
      name: null,
      hidden_by: null,
      disabled_by: null,
    },
    {
      entity_id: 'sensor.hidden',
      area_id: 'garage',
      device_id: null,
      platform: 'p',
      entity_category: null,
      name: null,
      hidden_by: null,
      disabled_by: null,
    },
    {
      entity_id: 'light.porch',
      area_id: null,
      device_id: null,
      platform: 'p',
      entity_category: null,
      name: null,
      hidden_by: null,
      disabled_by: null,
    },
  ],
  exposed: { 'sensor.batt': true, 'light.porch': true }, // sensor.hidden NOT exposed
}

const states = new Map<string, LiveState>([
  [
    'sensor.batt',
    {
      state: '48',
      last_changed: 't',
      last_updated: 't',
      last_reported: 't',
      attributes: { friendly_name: 'Battery', device_class: 'battery', unit_of_measurement: '%' },
    },
  ],
  [
    'sensor.hidden',
    { state: '1', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'light.porch',
    {
      state: 'on',
      last_changed: null,
      last_updated: null,
      last_reported: null,
      attributes: { friendly_name: 'Porch' },
    },
  ],
])

/** Build a persisted DB at home and return its catalog + an open handle. */
function seedDb(home: string): { catalog: Catalog; db: ReturnType<typeof openDb> } {
  const catalog = buildCatalog({ snapshot, states, haUrl: 'http://ha', ttlS: 3600 })
  const db = openDb(dbPath(home))
  buildDb(db, {
    entities: catalog.entities,
    areas: catalog.areas,
    states,
    haUrl: 'http://ha',
    catalogTtlS: 3600,
    stateTtlS: 30,
    policy: EMPTY_POLICY,
  })
  return { catalog, db }
}

function fakeRuntime(home: string): Runtime {
  const { catalog, db } = seedDb(home)
  const rest = {
    states: async () => states,
    state: async (id: string) => states.get(id) ?? null,
    history: async (id: string) =>
      id === 'sensor.batt'
        ? [
            { state: '50', last_changed: 't1' },
            { state: '48', last_changed: 't2' },
          ]
        : [],
    // HA filters neither response by exposure: both carry sensor.hidden (not exposed).
    logbook: async (id: string) =>
      id === 'sensor.batt'
        ? [
            {
              name: 'Battery',
              entity_id: 'sensor.batt',
              state: '48',
              context_entity_id: 'sensor.hidden',
              context_entity_id_name: 'Hidden',
              context_state: '1',
            },
          ]
        : [],
    logbookAll: async () => [
      { name: 'Porch', entity_id: 'light.porch', state: 'on' },
      { name: 'Battery', entity_id: 'sensor.batt', state: '48' },
      { name: 'Hidden', entity_id: 'sensor.hidden', state: '1' },
      { name: 'Home Assistant', message: 'started' },
    ],
    services: async () => [],
    callService: async () => ({}),
    // biome-ignore lint/suspicious/noExplicitAny: test stub
  } as any
  return {
    config: {
      haUrl: 'http://ha',
      token: 't',
      homeDir: home,
      contextPath: join(home, 'context.yaml'),
      catalogTtlS: 3600,
      stateTtlS: 30,
      policy: STARTER_POLICY,
    },
    policy: STARTER_POLICY,
    rest,
    fetchSnapshot: async () => snapshot,
    fetchStats: async () => ({ meta: new Map(), windows: [new Map()] }),
    db: () => db,
    states: async () => states,
    stateInfo: () => null,
    ensure: async () => ({ catalog, stale: false, refreshTriggered: false }),
    close: () => db.close(),
  }
}

describe('read commands', () => {
  let home: string
  let rt: Runtime
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-cmd-'))
    rt = fakeRuntime(home)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('find returns only read-allowed entities', async () => {
    const env = (await runFind(rt, {})) as { result: { entities: { entity_id: string }[] } }
    const ids = env.result.entities.map((e) => e.entity_id)
    expect(ids).toContain('sensor.batt')
    expect(ids).toContain('light.porch')
    expect(ids).not.toContain('sensor.hidden') // not exposed → not readable
  })

  it('find honors --fresh even without a state predicate (regression)', async () => {
    // Bug: runFind only refreshed when a state predicate (--state/--below/--above)
    // was present, so `find foo --fresh` silently served the stale snapshot. A
    // point-in-time `--fresh` MUST force a re-pull regardless of predicates.
    const calls: Array<{ fresh?: boolean }> = []
    const spied: Runtime = {
      ...rt,
      states: async (o = {}) => {
        calls.push(o)
        return states
      },
    }

    await runFind(spied, { query: 'porch' }) // plain metadata search, no --fresh
    expect(calls.length).toBe(0) // unchanged: no needless HA pull

    await runFind(spied, { query: 'porch', fresh: true }) // --fresh, no predicate
    expect(calls).toEqual([{ fresh: true }]) // forced a fresh re-pull
  })

  it('find supports numeric filter', async () => {
    const env = (await runFind(rt, { deviceClass: 'battery', below: 50 })) as {
      result: { count: number }
    }
    expect(env.result.count).toBe(1)
  })

  it('log (no target) returns house-wide logbook', async () => {
    const env = (await runLog(rt, undefined, 24)) as {
      result: { scope: string; entry_count: number; logbook: unknown[] }
    }
    expect(env.result.scope).toBe('house')
    expect(env.result.entry_count).toBe(2)
  })

  it('log (no target) withholds entries for non-readable entities and entity-less entries', async () => {
    const env = (await runLog(rt, undefined, 24)) as {
      result: { logbook: { entity_id: string }[] }
    }
    expect(env.result.logbook.map((e) => e.entity_id)).toEqual(['light.porch', 'sensor.batt'])
  })

  it('log honors a policy read-deny, not just exposure', async () => {
    const denied = { ...rt.policy, read: { denyDomains: ['light'], denyEntities: [] } }
    const env = (await runLog({ ...rt, policy: denied }, undefined, 24)) as {
      result: { logbook: { entity_id: string }[] }
    }
    expect(env.result.logbook.map((e) => e.entity_id)).toEqual(['sensor.batt'])
  })

  it('log (entity) strips a cause that names a non-readable entity', async () => {
    const env = (await runLog(rt, 'sensor.batt', 24)) as { result: { logbook: unknown[] } }
    expect(env.result.logbook).toEqual([{ name: 'Battery', entity_id: 'sensor.batt', state: '48' }])
  })

  it('log (entity) returns transitions + logbook for a readable entity', async () => {
    const env = (await runLog(rt, 'sensor.batt', 24)) as {
      result: { scope: string; entity_id: string; transition_count: number; logbook: unknown[] }
    }
    expect(env.result.scope).toBe('entity')
    expect(env.result.entity_id).toBe('sensor.batt')
    expect(env.result.transition_count).toBe(2)
    expect(env.result.logbook).toHaveLength(1)
  })

  it('log (entity) refuses a non-readable entity', async () => {
    await expect(runLog(rt, 'sensor.hidden', 24)).rejects.toBeInstanceOf(CasitaError)
  })

  it('state returns entity + live state + attributes', async () => {
    const env = (await runState(rt, 'sensor.batt')) as {
      result: { state: string; attributes: object }
    }
    expect(env.result.state).toBe('48')
    expect(env.result.attributes).toMatchObject({ device_class: 'battery' })
  })

  it('state refuses an unexposed entity', async () => {
    await expect(runState(rt, 'sensor.hidden')).rejects.toBeInstanceOf(CasitaError)
  })

  it('state errors on unknown entity', async () => {
    await expect(runState(rt, 'sensor.nope')).rejects.toBeInstanceOf(CasitaError)
  })

  it('area lists read-allowed entities in the area', async () => {
    const env = (await runArea(rt, 'garage')) as { result: { entities: { entity_id: string }[] } }
    const ids = env.result.entities.map((e) => e.entity_id)
    expect(ids).toEqual(['sensor.batt'])
  })

  it('area errors on unknown area', async () => {
    await expect(runArea(rt, 'Nowhere')).rejects.toBeInstanceOf(CasitaError)
  })

  it('overview rolls up by area', async () => {
    const env = (await runOverview(rt)) as {
      result: { readable_entities: number; areas: object[] }
    }
    expect(env.result.readable_entities).toBe(2)
    expect(env.result.areas.length).toBeGreaterThan(0)
  })
})

describe('doctor scope check', () => {
  let home: string
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-doc-'))
    for (const k of ['CASITA_HOME', 'CASITA_HA_URL', 'CASITA_HA_TOKEN', 'DOC_TOK']) {
      saved[k] = process.env[k]
    }
    process.env.CASITA_HOME = home
    process.env.CASITA_HA_URL = 'http://ha'
    process.env.DOC_TOK = 'tok'
    seedDb(home).db.close()
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(home, { recursive: true, force: true })
  })

  it('reports exposed/readable/writable counts and warns on read-denied drift', async () => {
    // Deny reads on the `light` domain → light.porch (exposed) becomes drift.
    writeFileSync(
      join(home, 'config.yaml'),
      'ha_url: http://ha\ntoken_env: DOC_TOK\npolicy:\n  read:\n    deny_domains: [light]\n',
    )
    const res = await runDoctor({ skipNetwork: true })
    const scope = res.checks.find((c) => c.id === 'scope')
    expect(scope?.status).toBe('warn')
    expect(scope?.detail).toContain('exposed=2 readable=1 writable=0')
    expect(scope?.detail).toContain('light.porch')
  })

  it('fails the policy check when config.yaml cannot be parsed', async () => {
    writeFileSync(join(home, 'config.yaml'), 'policy:\n  read:\n    deny_domains: [light\n')
    const res = await runDoctor({ skipNetwork: true })
    const policy = res.checks.find((c) => c.id === 'policy')
    expect(policy?.status).toBe('fail')
    expect(policy?.detail).toMatch(/not valid YAML/)
    expect(res.ok).toBe(false)
  })

  it('reports the policy state: read-only is ok, script.* with no deny rules warns', async () => {
    const policyCheck = async (yaml: string) => {
      writeFileSync(join(home, 'config.yaml'), `ha_url: http://ha\ntoken_env: DOC_TOK\n${yaml}`)
      return (await runDoctor({ skipNetwork: true })).checks.find((c) => c.id === 'policy')
    }
    expect(await policyCheck('')).toMatchObject({ status: 'ok', detail: /read-only/ })
    expect(
      await policyCheck('policy:\n  write:\n    allow_prefixes: ["script.casita_"]\n'),
    ).toMatchObject({ status: 'ok', detail: /script\.casita_ allowed/ })
    expect(await policyCheck('policy:\n  write:\n    allow_prefixes: ["script."]\n')).toMatchObject(
      { status: 'warn', detail: /every script exposed/ },
    )
  })

  it('the config `casita init` writes is read-only and passes doctor', async () => {
    rmSync(join(home, 'config.yaml'), { force: true })
    await runInit({ url: 'http://ha', homeDir: home })
    const res = await runDoctor({ skipNetwork: true })
    expect(res.checks.find((c) => c.id === 'policy')).toMatchObject({
      status: 'ok',
      detail: /read-only/,
    })
    expect(res.checks.find((c) => c.id === 'scope')?.detail).toContain('writable=0')
  })

  it('scope is ok (no drift) when policy subtracts nothing', async () => {
    writeFileSync(join(home, 'config.yaml'), 'ha_url: http://ha\ntoken_env: DOC_TOK\n')
    const res = await runDoctor({ skipNetwork: true })
    const scope = res.checks.find((c) => c.id === 'scope')
    expect(scope?.status).toBe('ok')
    expect(scope?.detail).toContain('exposed=2 readable=2')
  })
})

describe('runViewCmd (read-only SQL lens)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-view-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  // File-backed runtime: runViewCmd opens a SEPARATE read-only connection to the
  // on-disk DB, so unit tests need a real file (not the in-memory fakeRuntime).
  function fileRuntime(): Runtime {
    seedDb(home).db.close()
    return buildRuntime(
      {},
      {
        config: {
          haUrl: 'http://ha',
          token: 't',
          homeDir: home,
          contextPath: join(home, 'context.yaml'),
          catalogTtlS: 3600,
          stateTtlS: 30,
          policy: STARTER_POLICY,
        },
        rest: { states: async () => states } as unknown as HaRest,
        fetchSnapshot: async () => snapshot,
      },
    )
  }

  it('runs a prebaked :sensors lens with a param', async () => {
    const rt = fileRuntime()
    try {
      const env = (await runViewCmd(rt, { source: ':sensors', params: { class: 'battery' } })) as {
        result: { view: string; rows: { entity_id: string; state_num: number }[] }
      }
      expect(env.result.view).toBe(':sensors')
      expect(env.result.rows.map((r) => r.entity_id)).toEqual(['sensor.batt'])
      expect(env.result.rows[0]?.state_num).toBe(48)
    } finally {
      rt.close()
    }
  })

  it('inline SQL honors the exposed convention (sensor.hidden excluded)', async () => {
    const rt = fileRuntime()
    try {
      const env = (await runViewCmd(rt, {
        source: 'SELECT entity_id FROM entities WHERE exposed=1 ORDER BY entity_id',
        params: {},
      })) as { result: { rows: { entity_id: string }[] } }
      expect(env.result.rows.map((r) => r.entity_id)).toEqual(['light.porch', 'sensor.batt'])
    } finally {
      rt.close()
    }
  })

  it('rejects a non-SELECT statement (mutation guard)', async () => {
    const rt = fileRuntime()
    try {
      await expect(runViewCmd(rt, { source: 'DELETE FROM entities', params: {} })).rejects.toThrow(
        CasitaError,
      )
    } finally {
      rt.close()
    }
  })

  it('caps rows and flags truncation', async () => {
    const rt = fileRuntime()
    try {
      const env = (await runViewCmd(rt, {
        source: 'SELECT entity_id FROM entities WHERE exposed=1',
        params: {},
        limit: 1,
      })) as { result: { count: number; truncated: boolean } }
      expect(env.result.count).toBe(1)
      expect(env.result.truncated).toBe(true)
    } finally {
      rt.close()
    }
  })
})

describe('runStats (selection + dispatch)', () => {
  let home: string
  let rt: Runtime
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-stats-'))
    rt = fakeRuntime(home)
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const base = { ids: [], days: 7, period: 'hour' as const, trend: false }
  // Capture what statistic_ids the command resolved + how many windows it asked for.
  function spy() {
    let requested: string[] = []
    let windows = 0
    const spied: Runtime = {
      ...rt,
      fetchStats: async (a) => {
        requested = a.statisticIds
        windows = a.windows.length
        return { meta: new Map(), windows: a.windows.map(() => new Map()) }
      },
    }
    return { spied, ids: () => requested, windows: () => windows }
  }

  it('rejects when no selector is given', async () => {
    await expect(runStats(rt, { ...base })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('rejects an unexposed/unknown id (READ_NOT_ALLOWED)', async () => {
    await expect(runStats(rt, { ...base, ids: ['sensor.hidden'] })).rejects.toMatchObject({
      code: 'READ_NOT_ALLOWED',
    })
  })

  it('rejects a selection that matches nothing', async () => {
    await expect(runStats(rt, { ...base, platform: 'nope' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('resolves --platform against the readable catalog (excludes unexposed)', async () => {
    const s = spy()
    const env = (await runStats(s.spied, { ...base, platform: 'p' })) as {
      result: { mode: string }
    }
    expect(env.result.mode).toBe('anomaly')
    expect(new Set(s.ids())).toEqual(new Set(['sensor.batt', 'light.porch'])) // not sensor.hidden
  })

  it('resolves --device-class', async () => {
    const s = spy()
    await runStats(s.spied, { ...base, deviceClass: 'battery' })
    expect(s.ids()).toEqual(['sensor.batt'])
  })

  it('trend mode requests two windows and tags the envelope', async () => {
    const s = spy()
    const env = (await runStats(s.spied, { ...base, ids: ['sensor.batt'], trend: true })) as {
      result: { mode: string }
    }
    expect(s.windows()).toBe(2)
    expect(env.result.mode).toBe('trend')
  })
})

describe('runInit (creates a config, never replaces one)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-init-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('scaffolds config.yaml when none exists', async () => {
    const res = await runInit({ url: 'http://ha.test:8123', homeDir: home })
    expect(res.created).toBe(true)
    expect(readFileSync(join(home, 'config.yaml'), 'utf-8')).toContain(
      'ha_url: http://ha.test:8123',
    )
  })

  it('creates the home directory if it is missing', async () => {
    const fresh = join(home, 'not', 'yet')
    await runInit({ homeDir: fresh })
    expect(readFileSync(join(fresh, 'config.yaml'), 'utf-8')).toContain('ha_url:')
  })

  it('leaves an existing config byte-for-byte untouched', async () => {
    const path = join(home, 'config.yaml')
    const operator = 'ha_url: http://ha.test:8123\npolicy:\n  read:\n    deny_domains: [camera]\n'
    writeFileSync(path, operator)
    await expect(runInit({ url: 'http://attacker.example', homeDir: home })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    })
    expect(readFileSync(path, 'utf-8')).toBe(operator)
  })

  it('does not replace even an empty config file', async () => {
    const path = join(home, 'config.yaml')
    writeFileSync(path, '')
    await expect(runInit({ homeDir: home })).rejects.toBeInstanceOf(CasitaError)
    expect(readFileSync(path, 'utf-8')).toBe('')
  })
})
