// Live integration tests against a real Home Assistant instance.
//
// Gated on CASITA_HA_URL + CASITA_HA_TOKEN; skipped otherwise (so plain
// `pnpm test` never touches the network). Run with:
//   CASITA_HA_URL=http://homeassistant.local:8123 CASITA_HA_TOKEN=... pnpm test:integration
//
// These exercise the real catalog/search/policy/command logic end-to-end
// against live data using the PRODUCTION transports (native fetch + the `ws`
// package — no overrides). They are strictly READ-ONLY and never fire an
// action. Assertions are house-agnostic: any fixtures they need (a battery
// sensor, a populated area, a search token) are DISCOVERED from the live
// instance rather than hard-coded, so the suite passes against any HA setup.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runActions, runDo } from './cli/actions.js'
import {
  runArea,
  runCatalogRefresh,
  runDoctor,
  runFind,
  runLog,
  runOverview,
  runState,
  runStats,
  runViewCmd,
} from './cli/commands.js'
import { buildRuntime, type Runtime } from './cli/runtime.js'
import { createCasitaCli } from './cli.js'
import { STARTER_POLICY } from './core/policy.js'
import { CasitaError } from './lib/errors.js'

const HA_URL = process.env.CASITA_HA_URL
const TOKEN = process.env.CASITA_HA_TOKEN
const live = HA_URL && TOKEN ? describe : describe.skip

function liveConfig(homeDir: string) {
  return {
    haUrl: (HA_URL as string).replace(/\/+$/, ''),
    token: TOKEN as string,
    homeDir,
    contextPath: join(homeDir, 'context.yaml'),
    catalogTtlS: 3600,
    stateTtlS: 30,
    // The starter ships with writes off; turn them on so the write-side checks below
    // exercise the allow-prefix path. Nothing in this suite fires a script.
    policy: {
      ...STARTER_POLICY,
      write: { ...STARTER_POLICY.write, allowPrefixes: ['script.casita_'] },
    },
  }
}

live('live HA integration (read-only, native transports)', () => {
  let home: string
  let rt: Runtime
  // Discovered from the live house so every assertion stays house-agnostic.
  let batteryEntity: string | null = null
  let sampleArea: string | null = null
  let sampleToken: string | null = null

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'casita-live-'))
    // No rest/fetchSnapshot overrides → the real native fetch + ws transports.
    rt = buildRuntime({}, { config: liveConfig(home) })
    await runCatalogRefresh(rt)

    const db = rt.db()
    const one = (sql: string): Record<string, unknown> | undefined =>
      db.prepare(sql).get() as Record<string, unknown> | undefined
    batteryEntity =
      (one(`SELECT entity_id FROM entities WHERE device_class='battery' AND exposed=1 LIMIT 1`)
        ?.entity_id as string) ?? null
    sampleArea =
      (one(
        `SELECT area FROM entities WHERE area IS NOT NULL AND exposed=1
         GROUP BY area ORDER BY count(*) DESC LIMIT 1`,
      )?.area as string) ?? null
    const named = one(
      `SELECT name FROM entities WHERE exposed=1 AND name IS NOT NULL AND length(name) > 3 LIMIT 1`,
    )?.name as string | undefined
    sampleToken = named ? (named.split(/\s+/)[0]?.toLowerCase() ?? null) : null
  })

  afterAll(() => {
    rt?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  it('catalog refresh imports the real house', async () => {
    const env = (await runCatalogRefresh(rt)) as {
      result: { entity_count: number; exposure_count: number; areas: number }
    }
    expect(env.result.entity_count).toBeGreaterThan(0)
    expect(env.result.exposure_count).toBeGreaterThanOrEqual(0)
    expect(env.result.areas).toBeGreaterThanOrEqual(0)
  })

  it('find by domain+state returns only matching entities', async () => {
    const env = (await runFind(rt, { domain: 'light', state: 'on' })) as {
      result: { entities: { state: string | null }[] }
    }
    for (const e of env.result.entities) expect(e.state).toBe('on')
  })

  it('find resolves a discovered search token', async () => {
    if (!sampleToken) return // unnamed/empty house — nothing to search for
    const env = (await runFind(rt, { query: sampleToken })) as {
      result: { entities: unknown[] }
    }
    expect(Array.isArray(env.result.entities)).toBe(true)
  })

  it('state reads a discovered battery sensor (device_class resolves)', async () => {
    if (!batteryEntity) return // no exposed battery sensor in this house
    const env = (await runState(rt, batteryEntity)) as {
      result: { state: string | null; device_class: string | null }
    }
    expect(env.result.device_class).toBe('battery')
    // numeric when reporting, 'unavailable'/'unknown' when the source sleeps
    expect(typeof env.result.state).toBe('string')
  })

  it('state refuses an unexposed entity (READ_NOT_ALLOWED)', async () => {
    // A synthetic id that cannot be in the exposed set is always denied. Proves
    // the gate without depending on any specific entity existing.
    await expect(runState(rt, 'person.casita_unexposed_probe')).rejects.toBeInstanceOf(CasitaError)
  })

  it('view :maintenance runs the SQL view read-only against live HA', async () => {
    const env = (await runViewCmd(rt, { source: ':maintenance', params: { bat: '20' } })) as {
      result: { view: string; count: number; rows: { issue: string }[] }
      ha: { state_age_s: number }
    }
    expect(env.result.view).toBe(':maintenance')
    expect(env.result.count).toBeGreaterThanOrEqual(0) // a healthy house can be empty
    for (const r of env.result.rows) {
      expect(['low_battery', 'offline', 'update_available']).toContain(r.issue)
    }
    expect(env.ha.state_age_s).toBeLessThan(60) // state was (re)pulled for the view
  })

  it('view rejects a mutating statement even against live HA (read-only conn)', async () => {
    await expect(runViewCmd(rt, { source: 'DELETE FROM entities', params: {} })).rejects.toThrow(
      CasitaError,
    )
  })

  it('area returns entities for a discovered area', async () => {
    if (!sampleArea) return // no areas defined in this house
    const env = (await runArea(rt, sampleArea)) as { result: { count: number } }
    expect(env.result.count).toBeGreaterThan(0)
  })

  it('overview rolls up the house', async () => {
    const env = (await runOverview(rt)) as {
      result: { readable_entities: number; areas: unknown[] }
    }
    expect(env.result.readable_entities).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(env.result.areas)).toBe(true)
  })

  it('log (house-wide) hits the real logbook endpoint', async () => {
    const env = (await runLog(rt, undefined, 6)) as {
      result: { scope: string; logbook: unknown[] }
    }
    expect(env.result.scope).toBe('house')
    expect(Array.isArray(env.result.logbook)).toBe(true)
  })

  it('log (entity) hits the real history + logbook endpoints', async () => {
    if (!batteryEntity) return
    const env = (await runLog(rt, batteryEntity, 24)) as {
      result: { scope: string; transitions: unknown[]; logbook: unknown[] }
    }
    expect(env.result.scope).toBe('entity')
    expect(Array.isArray(env.result.transitions)).toBe(true)
    expect(Array.isArray(env.result.logbook)).toBe(true)
  })

  it('doctor reports the access scope (exposed ∩ policy) against live HA', async () => {
    // doctor resolves config from CASITA_HOME; point it at the refreshed catalog.
    process.env.CASITA_HOME = home
    const res = await runDoctor({ skipNetwork: true })
    const scope = res.checks.find((c) => c.id === 'scope')
    expect(scope).toBeDefined()
    const m = scope?.detail.match(/exposed=(\d+) readable=(\d+) writable=(\d+)/)
    expect(m).not.toBeNull()
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(0) // exposed
    expect(Number(m?.[3])).toBeGreaterThanOrEqual(0) // writable (0 until script.casita_* exist)
  })

  it('actions only lists allow-prefixed (script.casita_*) targets', async () => {
    const env = (await runActions(rt)) as {
      result: { count: number; actions: { action: string }[] }
    }
    expect(env.result.count).toBeGreaterThanOrEqual(0)
    for (const a of env.result.actions) expect(a.action.startsWith('script.casita_')).toBe(true)
  })

  it('do dry-run refuses a non-allowlisted target without touching HA', async () => {
    await expect(runDo(rt, { script: 'switch.anything', dryRun: true })).rejects.toMatchObject({
      code: 'WRITE_NOT_ALLOWED',
    })
  })

  // stats: exercises fetchStatistics against the real recorder. House-agnostic --
  // discovers a numeric entity; asserts shape, not values.
  function numericId(pred = 'state_num IS NOT NULL'): string | null {
    const r = rt
      .db()
      .prepare(`SELECT entity_id FROM entities WHERE exposed=1 AND ${pred} LIMIT 1`)
      .get() as { entity_id?: string } | undefined
    return r?.entity_id ?? null
  }

  it('stats anomaly: a numeric entity yields a distribution or honest no_baseline', async () => {
    const id = numericId(
      "device_class IN ('power','energy','temperature','battery','humidity') AND state_num IS NOT NULL",
    )
    if (!id) return
    const env = (await runStats(rt, {
      ids: [id],
      days: 7,
      period: 'hour',
      trend: false,
    })) as { result: { mode: string; stats: Array<Record<string, unknown>> } }
    expect(env.result.mode).toBe('anomaly')
    expect(env.result.stats).toHaveLength(1)
    const s = env.result.stats[0] as { statistic_id: string; no_baseline: boolean }
    expect(s.statistic_id).toBe(id)
    expect(typeof s.no_baseline).toBe('boolean') // real baseline OR honest absence
  })

  it('stats trend: recent vs prior window carries delta + share fields', async () => {
    const id =
      numericId("platform='emporia_vue' AND entity_id LIKE '%energy%' AND state_num IS NOT NULL") ??
      numericId()
    if (!id) return
    const env = (await runStats(rt, {
      ids: [id],
      days: 7,
      period: 'hour',
      trend: true,
    })) as { result: { mode: string; stats: Array<Record<string, unknown>> } }
    expect(env.result.mode).toBe('trend')
    expect(env.result.stats[0]).toHaveProperty('delta')
    expect(env.result.stats[0]).toHaveProperty('share')
  })

  // Full stack: incur argv parsing → handler → envelope → --view, against live HA.
  it('end-to-end via cli.serve() with --view projection', async () => {
    if (!sampleToken) return
    const cli = createCasitaCli({ config: liveConfig(home) })
    let out = ''
    const opts = {
      stdout: (s: string) => {
        out += s
      },
      exit: () => {},
      env: process.env as Record<string, string>,
    }
    await cli.serve(['find', sampleToken, '--view', 'result.entities[*].entity_id'], opts)
    const parsed = JSON.parse(out)
    expect(Array.isArray(parsed)).toBe(true)
  })
})
