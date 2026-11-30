// Catalog: the slow-moving structural model of the house, persisted in the
// SQLite cache (see db.ts). Two clocks:
//   - structure (entities/areas/FTS) = slow. Stale-while-revalidate: a stale
//     read serves the cache immediately and fires a detached background refresh;
//     only a COLD start (no cache) blocks. A lockfile prevents refresh stampedes.
//   - state snapshot = fast. Refreshed in place by ensureStateFresh (block on
//     stale, since /api/states is cheap); served with an age so a stale snapshot
//     is never presented as live.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CasitaError, ErrorCodes } from '../lib/errors.js'
import type { Catalog, CatalogEntity, LiveState } from '../lib/types.js'
import { type ContextRule, compileContextRules, loadContextRules } from './context.js'
import {
  buildDb,
  type Db,
  loadAreas,
  loadEntities,
  loadStates,
  openDb,
  readMeta,
  refreshStates,
} from './db.js'
import type { HaRegistrySnapshot } from './ha-ws.js'
import { isReadAllowed, type Policy } from './policy.js'

const DB_FILE = 'casita.db'
const LOCK_FILE = 'catalog.refresh.lock'
const LOCK_STALE_MS = 60_000
// How far past its TTL (as a multiple of it) a cached catalog may still be served.
// The catalog holds the exposure list, so serving it stale means honoring exposure the
// owner may since have revoked. Up to this bound a stale read is answered from cache and
// refreshed in the background; past it the read waits for a refresh and fails if the
// refresh fails. That makes the revocation lag finite (2x catalog_ttl_s) even when the
// background refresh is broken or reads are hours apart, at the price of a slow first
// read after a quiet period and errors, not old data, while HA can't be refreshed from.
const HARD_STALE_FACTOR = 2

export function dbPath(homeDir: string): string {
  return join(homeDir, DB_FILE)
}

/**
 * Pure join: registries + exposure + live states → Catalog. Stores HA facts
 * only; policy verdicts (read/write_allowed) are derived live at query time.
 */
export function buildCatalog(args: {
  snapshot: HaRegistrySnapshot
  states: Map<string, LiveState>
  haUrl: string
  ttlS: number
  stateTtlS?: number
  /** Per-entity context rules (from context.yaml); resolved onto each entity. */
  contextRules?: ContextRule[]
  now?: Date
}): Catalog {
  const { snapshot, states, haUrl, ttlS } = args
  const now = args.now ?? new Date()
  const stateTtlS = args.stateTtlS ?? 30
  const resolveContext = compileContextRules(args.contextRules ?? [])

  const areaById = new Map(snapshot.areas.map((a) => [a.area_id, a]))
  const floorById = new Map(snapshot.floors.map((f) => [f.floor_id, f]))
  const deviceById = new Map(snapshot.devices.map((d) => [d.id, d]))
  const regById = new Map(snapshot.entities.map((e) => [e.entity_id, e]))

  const entities: CatalogEntity[] = []
  for (const [entityId, live] of states) {
    const reg = regById.get(entityId)
    const domain = entityId.split('.')[0] ?? ''
    // Area: explicit entity area wins; otherwise inherit from the device.
    const areaId =
      reg?.area_id ?? (reg?.device_id ? (deviceById.get(reg.device_id)?.area_id ?? null) : null)
    const area = areaId ? (areaById.get(areaId)?.name ?? null) : null
    const floorId = areaId ? (areaById.get(areaId)?.floor_id ?? null) : null
    const floor = floorId ? (floorById.get(floorId)?.name ?? null) : null
    const name =
      (typeof live.attributes.friendly_name === 'string' ? live.attributes.friendly_name : null) ??
      reg?.name ??
      reg?.original_name ??
      entityId

    entities.push({
      entity_id: entityId,
      name,
      domain,
      aliases: reg?.aliases ?? [],
      area_id: areaId,
      area,
      floor,
      device_class:
        typeof live.attributes.device_class === 'string' ? live.attributes.device_class : null,
      unit:
        typeof live.attributes.unit_of_measurement === 'string'
          ? live.attributes.unit_of_measurement
          : null,
      platform: reg?.platform ?? null,
      entity_category: reg?.entity_category ?? null,
      exposed: snapshot.exposed[entityId] === true,
      context: resolveContext(entityId),
    })
  }
  entities.sort((a, b) => a.entity_id.localeCompare(b.entity_id))

  const areas: Catalog['areas'] = {}
  for (const a of snapshot.areas) {
    areas[a.area_id] = {
      name: a.name,
      floor: a.floor_id ? (floorById.get(a.floor_id)?.name ?? null) : null,
    }
  }

  const ts = now.toISOString()
  return {
    meta: {
      refreshed_at: ts,
      ttl_s: ttlS,
      state_refreshed_at: ts,
      state_ttl_s: stateTtlS,
      ha_url: haUrl,
      entity_count: entities.length,
      exposure_count: entities.filter((e) => e.exposed).length,
    },
    areas,
    entities,
  }
}

// ── Reconstruct the Catalog shape from the DB ─────────────────────────────────

/** Reconstruct a Catalog from an open DB handle, or null if never built. */
export function catalogFromDb(db: Db): Catalog | null {
  const meta = readMeta(db)
  if (!meta) return null
  return {
    meta: {
      refreshed_at: meta.catalog_refreshed_at,
      ttl_s: meta.catalog_ttl_s,
      state_refreshed_at: meta.state_fetched_at,
      state_ttl_s: meta.state_ttl_s,
      ha_url: meta.ha_url,
      entity_count: meta.entity_count,
      exposure_count: meta.exposure_count,
    },
    areas: loadAreas(db),
    entities: loadEntities(db),
  }
}

/** Open the persisted DB read-only and reconstruct the Catalog (doctor/offline). */
export function loadCatalog(homeDir: string): Catalog | null {
  const p = dbPath(homeDir)
  if (!existsSync(p)) return null
  const db = openDb(p, { readOnly: true })
  try {
    return catalogFromDb(db)
  } catch {
    return null
  } finally {
    db.close()
  }
}

export function catalogAgeS(catalog: Catalog, now: Date = new Date()): number {
  return Math.max(0, Math.round((now.getTime() - Date.parse(catalog.meta.refreshed_at)) / 1000))
}

export function stateAgeS(catalog: Catalog, now: Date = new Date()): number {
  return Math.max(
    0,
    Math.round((now.getTime() - Date.parse(catalog.meta.state_refreshed_at)) / 1000),
  )
}

export function isStale(catalog: Catalog, now: Date = new Date()): boolean {
  return catalogAgeS(catalog, now) > catalog.meta.ttl_s
}

export function isStateStale(catalog: Catalog, now: Date = new Date()): boolean {
  return stateAgeS(catalog, now) > catalog.meta.state_ttl_s
}

// ── Refresh lock (stampede guard) ──────────────────────────────────────────

function lockPath(homeDir: string): string {
  return join(homeDir, LOCK_FILE)
}

export function isRefreshInProgress(homeDir: string): boolean {
  const p = lockPath(homeDir)
  if (!existsSync(p)) return false
  try {
    const age = Date.now() - statSync(p).mtimeMs
    if (age > LOCK_STALE_MS) {
      rmSync(p, { force: true }) // dead refresh; reclaim
      return false
    }
    return true
  } catch {
    return false
  }
}

function writeLock(homeDir: string): void {
  mkdirSync(homeDir, { recursive: true })
  writeFileSync(
    lockPath(homeDir),
    JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
  )
}

function clearLock(homeDir: string): void {
  rmSync(lockPath(homeDir), { force: true })
}

export interface RefreshDeps {
  fetchSnapshot: () => Promise<HaRegistrySnapshot>
  fetchStates: () => Promise<Map<string, LiveState>>
}

export interface RefreshConfig {
  haUrl: string
  homeDir: string
  catalogTtlS: number
  stateTtlS: number
  /** Path to the context annotations file; absent ⇒ no context resolved. */
  contextPath?: string | undefined
  /** Read gate applied at materialize/refresh: only readable entities keep live values. */
  policy: Policy
}

/**
 * Synchronous (awaited) full refresh: fetch, build, persist to the DB. Writes
 * both clocks (structure + a fresh state snapshot). Clears the lock on exit.
 * Used for cold start and explicit `catalog refresh`.
 */
export async function refreshCatalog(
  config: RefreshConfig,
  deps: RefreshDeps,
  db: Db,
): Promise<Catalog> {
  try {
    const [snapshot, states] = await Promise.all([deps.fetchSnapshot(), deps.fetchStates()])
    // Load context.yaml here (the side-effecting orchestrator), keeping buildCatalog
    // pure (rules in, not read from disk). A malformed file throws → the explicit
    // refresh reports it; a detached refresh aborts, leaving the prior catalog.
    const contextRules = loadContextRules(config.contextPath)
    const catalog = buildCatalog({
      snapshot,
      states,
      haUrl: config.haUrl,
      ttlS: config.catalogTtlS,
      stateTtlS: config.stateTtlS,
      contextRules,
    })
    buildDb(db, {
      entities: catalog.entities,
      areas: catalog.areas,
      states,
      haUrl: config.haUrl,
      catalogTtlS: config.catalogTtlS,
      stateTtlS: config.stateTtlS,
      policy: config.policy,
    })
    return catalogFromDb(db) ?? catalog
  } finally {
    clearLock(config.homeDir)
  }
}

/** Default detached refresh: spawn `casita catalog refresh` and return immediately. */
export function spawnDetachedRefresh(config: { haUrl: string; homeDir: string }): void {
  writeLock(config.homeDir)
  try {
    // Re-spawn the entry node is *currently running* (process.argv[1]). The old
    // `new URL('../bin.js', import.meta.url)` guessed a sibling path that does
    // not exist once tsup bundles this module into dist/bin.js (import.meta.url
    // IS dist/bin.js, so ../bin.js -> a phantom file) -> the detached child died
    // silently and the catalog never auto-refreshed. argv[1] is layout-agnostic.
    const binPath = process.argv[1]
    if (!binPath) {
      clearLock(config.homeDir) // no entry script to re-spawn; don't leave a phantom lock
      return
    }
    const child = spawn(process.execPath, [binPath, 'catalog', 'refresh'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, CASITA_HA_URL: config.haUrl, CASITA_HOME: config.homeDir },
    })
    child.unref()
  } catch {
    clearLock(config.homeDir) // spawn failed; don't leave a phantom lock
  }
}

export interface EnsureDeps extends RefreshDeps {
  config: RefreshConfig
  db: Db
  now?: Date
  /** Injectable for tests; defaults to spawnDetachedRefresh. */
  spawnRefresh?: (config: { haUrl: string; homeDir: string }) => void
}

export interface EnsureResult {
  catalog: Catalog
  stale: boolean
  refreshTriggered: boolean
}

/**
 * SWR entry point for the SLOW clock (structure):
 *  - cold start (no cache) → block on a sync full refresh
 *  - fresh cache → use it
 *  - stale cache → serve it now, fire a detached refresh (unless one is running)
 *  - cache older than HARD_STALE_FACTOR × TTL → block on a sync full refresh, like a
 *    cold start; a failed refresh fails the read instead of serving the old cache
 */
export async function ensureCatalogFresh(deps: EnsureDeps): Promise<EnsureResult> {
  const now = deps.now ?? new Date()
  const existing = catalogFromDb(deps.db)
  if (!existing || catalogAgeS(existing, now) > existing.meta.ttl_s * HARD_STALE_FACTOR) {
    const catalog = await refreshCatalog(deps.config, deps, deps.db)
    return { catalog, stale: false, refreshTriggered: true }
  }
  if (!isStale(existing, now)) {
    return { catalog: existing, stale: false, refreshTriggered: false }
  }
  let refreshTriggered = false
  if (!isRefreshInProgress(deps.config.homeDir)) {
    ;(deps.spawnRefresh ?? spawnDetachedRefresh)({
      haUrl: deps.config.haUrl,
      homeDir: deps.config.homeDir,
    })
    refreshTriggered = true
  }
  return { catalog: existing, stale: true, refreshTriggered }
}

export interface StateResult {
  states: Map<string, LiveState>
  ageS: number
  stale: boolean
}

/**
 * FAST clock (state snapshot). Block-on-stale: /api/states is cheap, so when the
 * snapshot is past TTL (or `force`) we re-pull inline and overwrite it. On a
 * fetch failure we serve the cached snapshot marked stale — UNLESS `force`, in
 * which case the caller demanded freshness and we surface the error.
 */
export async function ensureStateFresh(
  deps: EnsureDeps,
  opts: { force?: boolean } = {},
): Promise<StateResult> {
  const now = deps.now ?? new Date()
  const catalog = catalogFromDb(deps.db)
  // No catalog yet → caller should ensureCatalogFresh first; nothing to serve.
  if (!catalog) return { states: new Map(), ageS: 0, stale: false }

  const age = stateAgeS(catalog, now)
  const stale = age > catalog.meta.state_ttl_s
  if (opts.force || stale) {
    try {
      const states = await deps.fetchStates()
      refreshStates(deps.db, states, deps.config.policy, now)
      return { states, ageS: 0, stale: false }
    } catch (err) {
      if (opts.force) throw err
      return { states: loadStates(deps.db), ageS: age, stale: true } // serve cache, flag stale
    }
  }
  return { states: loadStates(deps.db), ageS: age, stale: false }
}

/** Guard: read commands must never emit a non-readable entity. Derived live from policy. */
export function readableEntities(catalog: Catalog, policy: Policy): CatalogEntity[] {
  return catalog.entities.filter((e) =>
    isReadAllowed({ exposed: e.exposed, entityId: e.entity_id, policy }),
  )
}

export function assertReadable(catalog: Catalog, entityId: string, policy: Policy): CatalogEntity {
  const e = catalog.entities.find((x) => x.entity_id === entityId)
  if (!e) {
    throw new CasitaError(ErrorCodes.ENTITY_UNKNOWN, `Unknown entity: ${entityId}`)
  }
  if (!isReadAllowed({ exposed: e.exposed, entityId, policy })) {
    throw new CasitaError(
      ErrorCodes.READ_NOT_ALLOWED,
      `${entityId} is not readable (not exposed to Assist, or policy-denied).`,
    )
  }
  return e
}
