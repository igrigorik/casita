import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveState } from '../lib/types.js'
import {
  buildCatalog,
  catalogAgeS,
  catalogFromDb,
  ensureCatalogFresh,
  ensureStateFresh,
  isRefreshInProgress,
  isStale,
  spawnDetachedRefresh,
} from './catalog.js'
import { buildDb, type Db, openDb, setMeta } from './db.js'
import type { HaRegistrySnapshot } from './ha-ws.js'
import { EMPTY_POLICY } from './policy.js'

// Mock child_process so spawnDetachedRefresh records its target instead of
// actually launching a process. (vitest hoists vi.mock above the imports.)
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}))

describe('spawnDetachedRefresh', () => {
  it('re-spawns the running CLI entry (an existing file), never a guessed sibling path', () => {
    // Regression guard for the SWR bug: `new URL('../bin.js', import.meta.url)`
    // resolved to a phantom path once bundled, so the detached refresh died and
    // the catalog never auto-refreshed. The child must target process.argv[1],
    // which by definition exists.
    const home = mkdtempSync(join(tmpdir(), 'casita-spawn-'))
    try {
      vi.mocked(spawn).mockClear()
      spawnDetachedRefresh({ haUrl: 'http://ha', homeDir: home })

      expect(spawn).toHaveBeenCalledOnce()
      const [exec, args] = vi.mocked(spawn).mock.calls[0] as [string, string[], unknown]
      expect(exec).toBe(process.execPath)
      const binPath = args[0]
      expect(binPath).toBe(process.argv[1])
      expect(binPath && existsSync(binPath)).toBeTruthy()
      expect(args.slice(1)).toEqual(['catalog', 'refresh'])
      // Lock acquired so concurrent reads don't stampede the refresh.
      expect(isRefreshInProgress(home)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

/** Seed an in-memory DB with a freshly-built catalog + states. */
function seed(db: Db, ttlS = 3600): void {
  const c = buildCatalog({ snapshot, states, haUrl: 'http://ha', ttlS })
  buildDb(db, {
    entities: c.entities,
    areas: c.areas,
    states,
    haUrl: 'http://ha',
    catalogTtlS: ttlS,
    stateTtlS: 30,
    policy: EMPTY_POLICY,
  })
}

const snapshot: HaRegistrySnapshot = {
  areas: [
    { area_id: 'garage', name: 'Garage', floor_id: 'main' },
    { area_id: 'living', name: 'Living Room', floor_id: null },
  ],
  floors: [{ floor_id: 'main', name: 'Main Floor' }],
  devices: [{ id: 'dev1', area_id: 'garage' }],
  entities: [
    {
      entity_id: 'sensor.car_a_battery_level',
      area_id: null,
      device_id: 'dev1', // area inherited from device
      platform: 'tesla_fleet',
      entity_category: null,
      name: null,
      hidden_by: null,
      disabled_by: null,
      aliases: ['tesla battery'],
    },
    {
      entity_id: 'lock.front_door',
      area_id: 'living',
      device_id: null,
      platform: 'zwave',
      entity_category: 'diagnostic',
      name: null,
      hidden_by: null,
      disabled_by: null,
    },
  ],
  exposed: { 'sensor.car_a_battery_level': true, 'lock.front_door': true },
}

const states = new Map<string, LiveState>([
  [
    'sensor.car_a_battery_level',
    {
      state: '48',
      last_changed: null,
      last_updated: null,
      last_reported: null,
      attributes: {
        friendly_name: 'Car A Battery level',
        device_class: 'battery',
        unit_of_measurement: '%',
      },
    },
  ],
  [
    'lock.front_door',
    {
      state: 'locked',
      last_changed: null,
      last_updated: null,
      last_reported: null,
      attributes: { friendly_name: 'Front Door' },
    },
  ],
])

describe('buildCatalog', () => {
  const cat = buildCatalog({
    snapshot,
    states,
    haUrl: 'http://ha',
    ttlS: 3600,
  })

  it('inherits area from device when entity area is null', () => {
    const e = cat.entities.find((x) => x.entity_id === 'sensor.car_a_battery_level')
    expect(e?.area).toBe('Garage')
    expect(e?.floor).toBe('Main Floor')
  })

  it('takes name from friendly_name and class/unit from attributes', () => {
    const e = cat.entities.find((x) => x.entity_id === 'sensor.car_a_battery_level')
    expect(e?.name).toBe('Car A Battery level')
    expect(e?.device_class).toBe('battery')
    expect(e?.unit).toBe('%')
    expect(e?.platform).toBe('tesla_fleet')
    expect(e?.aliases).toEqual(['tesla battery'])
    expect(e?.entity_category).toBeNull()
  })

  it('propagates entity_category from the registry (enables exposure audits)', () => {
    const lock = cat.entities.find((x) => x.entity_id === 'lock.front_door')
    expect(lock?.entity_category).toBe('diagnostic')
  })

  it('stores the exposure fact (no policy verdicts baked in)', () => {
    const lock = cat.entities.find((x) => x.entity_id === 'lock.front_door')
    expect(lock?.exposed).toBe(true)
    expect(lock).not.toHaveProperty('tier')
    expect(lock).not.toHaveProperty('read_allowed')
  })

  it('records meta counts', () => {
    expect(cat.meta.entity_count).toBe(2)
    expect(cat.meta.exposure_count).toBe(2)
  })
})

describe('staleness', () => {
  it('computes age and staleness', () => {
    const old = new Date(Date.now() - 7200_000).toISOString()
    const cat = {
      ...buildCatalog({ snapshot, states, haUrl: 'http://ha', ttlS: 3600 }),
      meta: {
        refreshed_at: old,
        ttl_s: 3600,
        state_refreshed_at: old,
        state_ttl_s: 30,
        ha_url: 'http://ha',
        entity_count: 0,
        exposure_count: 0,
      },
    }
    expect(catalogAgeS(cat)).toBeGreaterThan(3600)
    expect(isStale(cat)).toBe(true)
  })
})

describe('ensureCatalogFresh (SWR)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-cat-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const deps = (extra: object = {}) => ({
    config: {
      haUrl: 'http://ha',
      homeDir: home,
      catalogTtlS: 3600,
      stateTtlS: 30,
      policy: EMPTY_POLICY,
    },
    db: openDb(), // fresh in-memory DB per test
    fetchSnapshot: vi.fn(async () => snapshot),
    fetchStates: vi.fn(async () => states),
    ...extra,
  })

  it('cold start blocks and builds', async () => {
    const d = deps()
    const res = await ensureCatalogFresh(d)
    expect(res.refreshTriggered).toBe(true)
    expect(res.stale).toBe(false)
    expect(d.fetchSnapshot).toHaveBeenCalledOnce()
    expect(catalogFromDb(d.db)).not.toBeNull()
  })

  it('fresh cache is used without refresh', async () => {
    const spawn = vi.fn()
    const d = deps({ spawnRefresh: spawn })
    seed(d.db)
    const res = await ensureCatalogFresh(d)
    expect(res.stale).toBe(false)
    expect(res.refreshTriggered).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
    expect(d.fetchSnapshot).not.toHaveBeenCalled()
  })

  /** Backdate the seeded catalog (TTL 3600s) so it reads as `ageS` seconds old. */
  const age = (db: Db, ageS: number) =>
    setMeta(db, { catalog_refreshed_at: new Date(Date.now() - ageS * 1000).toISOString() })

  it('stale cache served immediately + fires detached refresh', async () => {
    const spawn = vi.fn()
    const d = deps({ spawnRefresh: spawn })
    seed(d.db)
    age(d.db, 5000) // past the TTL, inside the hard bound (2 x 3600)
    const res = await ensureCatalogFresh(d)
    expect(res.stale).toBe(true)
    expect(res.refreshTriggered).toBe(true)
    expect(spawn).toHaveBeenCalledOnce()
    expect(d.fetchSnapshot).not.toHaveBeenCalled() // served from cache, not blocked
  })

  it('past the hard bound: waits for a refresh, so revoked exposure is not served', async () => {
    const spawn = vi.fn()
    // The owner un-exposed the lock in HA after the cached catalog was built.
    const revoked = { ...snapshot, exposed: { 'sensor.car_a_battery_level': true } }
    const d = deps({ spawnRefresh: spawn, fetchSnapshot: vi.fn(async () => revoked) })
    seed(d.db)
    age(d.db, 7300)
    const res = await ensureCatalogFresh(d)
    expect(d.fetchSnapshot).toHaveBeenCalledOnce()
    expect(spawn).not.toHaveBeenCalled() // refreshed inline, not handed to the background
    expect(res.stale).toBe(false)
    expect(res.catalog.entities.find((e) => e.entity_id === 'lock.front_door')?.exposed).toBe(false)
  })

  it('past the hard bound with HA unreachable: the read fails, the old cache is not served', async () => {
    const d = deps({
      fetchSnapshot: vi.fn(async () => {
        throw new Error('HA down')
      }),
    })
    seed(d.db)
    age(d.db, 7300)
    await expect(ensureCatalogFresh(d)).rejects.toThrow('HA down')
  })
})

describe('ensureStateFresh (fast clock)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-state-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const freshStates = () =>
    new Map<string, LiveState>([
      [
        'sensor.car_a_battery_level',
        { state: '9', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
      ],
    ])

  const deps = (extra: object = {}) => ({
    config: {
      haUrl: 'http://ha',
      homeDir: home,
      catalogTtlS: 3600,
      stateTtlS: 30,
      policy: EMPTY_POLICY,
    },
    db: openDb(),
    fetchSnapshot: vi.fn(async () => snapshot),
    fetchStates: vi.fn(async () => freshStates()),
    ...extra,
  })

  it('fresh snapshot is served from cache (no HA call)', async () => {
    const d = deps()
    seed(d.db)
    const res = await ensureStateFresh(d)
    expect(d.fetchStates).not.toHaveBeenCalled()
    expect(res.stale).toBe(false)
    expect(res.states.get('sensor.car_a_battery_level')?.state).toBe('48') // original
  })

  it('stale snapshot blocks and re-pulls inline', async () => {
    const d = deps()
    seed(d.db)
    setMeta(d.db, { state_fetched_at: new Date(Date.now() - 60_000).toISOString() })
    const res = await ensureStateFresh(d)
    expect(d.fetchStates).toHaveBeenCalledOnce()
    expect(res.ageS).toBe(0)
    expect(res.states.get('sensor.car_a_battery_level')?.state).toBe('9') // re-pulled
  })

  it('force re-pulls even when fresh', async () => {
    const d = deps()
    seed(d.db)
    const res = await ensureStateFresh(d, { force: true })
    expect(d.fetchStates).toHaveBeenCalledOnce()
    expect(res.states.get('sensor.car_a_battery_level')?.state).toBe('9')
  })

  it('fetch failure (no force) serves the cached snapshot, flagged stale', async () => {
    const d = deps({
      fetchStates: vi.fn(async () => {
        throw new Error('HA down')
      }),
    })
    seed(d.db)
    setMeta(d.db, { state_fetched_at: new Date(Date.now() - 60_000).toISOString() })
    const res = await ensureStateFresh(d)
    expect(res.stale).toBe(true)
    expect(res.states.get('sensor.car_a_battery_level')?.state).toBe('48') // cached, not lost
  })

  it('fetch failure WITH force surfaces the error (caller demanded freshness)', async () => {
    const d = deps({
      fetchStates: vi.fn(async () => {
        throw new Error('HA down')
      }),
    })
    seed(d.db)
    await expect(ensureStateFresh(d, { force: true })).rejects.toThrow('HA down')
  })
})
