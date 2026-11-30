// SQLite mirror of HA — the PERSISTENT local cache and the substrate behind
// `find` (FTS5) and SQL `view` lenses.
//
// Two clocks, one file (~/.casita/casita.db):
//   - entities metadata + FTS index = SLOW clock. Built by `catalog refresh`;
//     reused across every command (find never rebuilds, never calls HA).
//   - state columns (state/state_num/last_changed/attrs) = FAST clock. A
//     snapshot stamped with `meta.state_fetched_at`; refreshed in place. Reads
//     always carry an age so a stale snapshot is never served AS live.
//
// Connections: trusted writers (buildDb/refreshStates) and our own `find` use a
// writable handle. Untrusted `view` SQL runs on a SEPARATE read-only connection
// (openDb(path,{readOnly:true})) — that handle is the real safety boundary.
//
// Engine: built-in `node:sqlite` (FTS5 + trigram), resolved via
// getBuiltinModule so the bundler can't mangle the `node:` specifier.
// `better-sqlite3` is a drop-in if the experimental API ever bites.

import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Catalog, CatalogEntity, ContextValue, LiveState } from '../lib/types.js'
import { isNormalState } from './context.js'
import { isReadAllowed, type Policy } from './policy.js'

// The DB mirrors only the READABLE universe's live values. state/state_num/
// last_changed/last_updated/attrs are stored ONLY for entities that pass the
// read gate (exposed ∩ not read-deny); everyone else keeps metadata for census
// but NULL values. This makes the read-only `view` connection incapable of
// surfacing withheld state (e.g. person.* GPS, read-denied cameras) via raw SQL
// — the same boundary find/state/area/overview enforce, applied at the source.

const { DatabaseSync: DatabaseSyncCtor } = process.getBuiltinModule('node:sqlite')

export type Db = DatabaseSync

/** Materialized row: catalog metadata + the state snapshot. */
export interface EntityRow {
  entity_id: string
  domain: string
  name: string
  aliases: string // JSON array
  area_id: string | null
  area: string | null
  floor: string | null
  device_class: string | null
  unit: string | null
  platform: string | null
  entity_category: string | null
  exposed: number
  state: string | null
  /** Numeric cast of state, or NULL when non-numeric. Powers `< 20` predicates. */
  state_num: number | null
  /** 1 when state ∈ context.normal_states (precomputed at write; see isNormalState).
   *  A third member of the state* family -- attention lenses skip it via `NOT state_normal`. */
  state_normal: number
  last_changed: string | null
  last_updated: string | null
  /** HA liveness heartbeat (every write, even unchanged). Cold ⇒ silent/dead. */
  last_reported: string | null
  attrs: string // JSON; long-tail attributes via json_extract(attrs,'$.x')
  context: string | null // JSON {text?, normal_states?}; surfaced via context ->> '$.text'
}

export function openDb(path = ':memory:', opts: { readOnly?: boolean } = {}): Db {
  const db = new DatabaseSyncCtor(path, opts.readOnly ? { readOnly: true } : {})
  // WAL so the read-only `view` connection never blocks the writer (no-op for :memory:).
  // busy_timeout is set on BOTH handles, and FIRST: during cold-start / concurrent
  // access (a detached refresh rebuilding the catalog while a foreground command
  // opens its own writable handle), a contending caller must WAIT for the lock,
  // not surface SQLITE_BUSY ("database is locked") that an agent misreads as "no
  // data". Order matters — `PRAGMA journal_mode=WAL` itself takes a lock, so the
  // timeout has to be in effect BEFORE it runs or the open races and throws.
  // 5s comfortably covers a full ~1k-entity rebuild.
  db.exec('PRAGMA busy_timeout=5000;')
  if (!opts.readOnly) db.exec('PRAGMA journal_mode=WAL;')
  return db
}

// ── Schema ───────────────────────────────────────────────────────────────────

const SCHEMA = `
CREATE TABLE IF NOT EXISTS entities(
  entity_id TEXT PRIMARY KEY, domain TEXT, name TEXT, aliases TEXT,
  area_id TEXT, area TEXT, floor TEXT, device_class TEXT, unit TEXT,
  platform TEXT, entity_category TEXT, exposed INTEGER,
  state TEXT, state_num REAL,
  -- state_normal: 1 when the live state is one this entity declares NORMAL
  -- (context.normal_states). Precomputed at write (isNormalState) so attention
  -- lenses filter on a plain bool; a third projection of state alongside state_num.
  state_normal INTEGER,
  last_changed TEXT, last_updated TEXT,
  -- last_reported: HA liveness heartbeat (bumped on EVERY write, even unchanged).
  -- The only timestamp that tells "alive but value-stable" from "frozen/silent";
  -- powers :stale (dead = silent) and the alive-aware state_normal mute.
  last_reported TEXT, attrs TEXT,
  -- Editorial annotation (JSON: {text?, normal_states?}), resolved from
  -- context.yaml at refresh. A regenerated projection, not a source of truth.
  -- CHECK guarantees the views only ever see well-formed JSON here.
  context TEXT, CHECK (context IS NULL OR json_valid(context))
);
CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(
  entity_id UNINDEXED, eid_text, name, aliases, area, device_class, tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS areas(area_id TEXT PRIMARY KEY, name TEXT, floor TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
`

/**
 * Full (re)build of the persistent DB from a freshly-fetched catalog + states.
 * One transaction: a concurrent read-only `view` connection sees the previous
 * snapshot until COMMIT (WAL), so there is no torn read. This is `catalog refresh`.
 */
export function buildDb(
  db: Db,
  args: {
    entities: CatalogEntity[]
    areas: Catalog['areas']
    states: Map<string, LiveState>
    haUrl: string
    catalogTtlS: number
    stateTtlS: number
    policy: Policy
    now?: Date
  },
): void {
  const now = args.now ?? new Date()
  const ts = now.toISOString()
  db.exec('BEGIN')
  try {
    // The persisted DB is a regenerated projection of HA + context.yaml, never a
    // source of truth -- so DROP + recreate rather than DELETE rows. This makes every
    // refresh SELF-MIGRATING: a schema change (e.g. the context column) takes effect on
    // the next refresh with no ALTER or version bookkeeping. Atomic under WAL: a
    // concurrent read-only `view` connection keeps its snapshot until COMMIT.
    db.exec(
      'DROP TABLE IF EXISTS entities; DROP TABLE IF EXISTS entities_fts; DROP TABLE IF EXISTS areas; DROP TABLE IF EXISTS meta;',
    )
    db.exec(SCHEMA)
    writeEntities(db, args.entities, args.states, args.policy, now)
    const insArea = db.prepare('INSERT INTO areas (area_id,name,floor) VALUES (?,?,?)')
    for (const [areaId, a] of Object.entries(args.areas)) insArea.run(areaId, a.name, a.floor)
    const exposure = args.entities.filter((e) => e.exposed).length
    setMeta(db, {
      catalog_refreshed_at: ts,
      catalog_ttl_s: String(args.catalogTtlS),
      state_fetched_at: ts,
      state_ttl_s: String(args.stateTtlS),
      ha_url: args.haUrl,
      entity_count: String(args.entities.length),
      exposure_count: String(exposure),
    })
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/** Insert entity rows + their FTS rows. Assumes a fresh (empty) entities table. */
function writeEntities(
  db: Db,
  entities: CatalogEntity[],
  states: Map<string, LiveState>,
  policy: Policy,
  now: Date = new Date(),
): void {
  const ins = db.prepare(`INSERT INTO entities
    (entity_id,domain,name,aliases,area_id,area,floor,device_class,unit,platform,entity_category,exposed,
     state,state_num,state_normal,last_changed,last_updated,last_reported,attrs,context)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const insFts = db.prepare(
    `INSERT INTO entities_fts (entity_id,eid_text,name,aliases,area,device_class) VALUES (?,?,?,?,?,?)`,
  )
  for (const e of entities) {
    // Redact live values for non-readable entities (the boundary, applied at
    // write time so even raw `view` SQL can't reach withheld state/attrs).
    const readable = isReadAllowed({ exposed: e.exposed, entityId: e.entity_id, policy })
    const live = readable ? states.get(e.entity_id) : undefined
    const state = live?.state ?? null
    const num = state != null ? Number.parseFloat(state) : Number.NaN
    ins.run(
      e.entity_id,
      e.domain,
      e.name,
      JSON.stringify(e.aliases),
      e.area_id,
      e.area,
      e.floor,
      e.device_class,
      e.unit,
      e.platform,
      e.entity_category,
      e.exposed ? 1 : 0,
      state,
      Number.isNaN(num) ? null : num,
      isNormalState(e.context ?? null, state, live?.last_reported ?? null, now) ? 1 : 0,
      live?.last_changed ?? null,
      live?.last_updated ?? null,
      live?.last_reported ?? null,
      readable ? JSON.stringify(live?.attributes ?? {}) : '{}',
      e.context != null ? JSON.stringify(e.context) : null,
    )
    insFts.run(
      e.entity_id,
      eidText(e.entity_id),
      e.name,
      e.aliases.join(' '),
      e.area ?? '',
      e.device_class ?? '',
    )
  }
}

/**
 * Fast-clock refresh: overwrite the state snapshot in place (metadata + FTS
 * untouched) and re-stamp meta.state_fetched_at. Cheap (~hundreds of UPDATEs).
 */
export function refreshStates(
  db: Db,
  states: Map<string, LiveState>,
  policy: Policy,
  now: Date = new Date(),
): void {
  // Exposure flags + context live in the DB; pull both once. Exposure lets the
  // readable gate be re-applied every fast-clock refresh (a tightened read-deny
  // propagates within state_ttl_s; a now-unreadable entity gets its state NULLed
  // rather than left stale). Context is the slow-clock annotation, untouched here,
  // but needed to RECOMPUTE state_normal: the fast clock changes `state`
  // independently of `catalog refresh`, so a normal-membership computed only at
  // catalog time would go stale the moment a --fresh pull moves the state in or
  // out of normal_states. So we recompute the bool alongside every state write.
  const metaById = new Map<string, { exposed: boolean; context: ContextValue | null }>(
    (
      db.prepare('SELECT entity_id, exposed, context FROM entities').all() as {
        entity_id: string
        exposed: number
        context: string | null
      }[]
    ).map((r) => [
      r.entity_id,
      { exposed: r.exposed === 1, context: r.context != null ? JSON.parse(r.context) : null },
    ]),
  )
  const upd = db.prepare(
    `UPDATE entities SET state=?, state_num=?, state_normal=?, last_changed=?, last_updated=?, last_reported=?, attrs=? WHERE entity_id=?`,
  )
  db.exec('BEGIN')
  try {
    for (const [entityId, live] of states) {
      const meta = metaById.get(entityId)
      const readable = isReadAllowed({
        exposed: meta?.exposed ?? false,
        entityId,
        policy,
      })
      if (!readable) {
        upd.run(null, null, 0, null, null, null, '{}', entityId)
        continue
      }
      const num = live.state != null ? Number.parseFloat(live.state) : Number.NaN
      upd.run(
        live.state ?? null,
        Number.isNaN(num) ? null : num,
        isNormalState(meta?.context ?? null, live.state ?? null, live.last_reported ?? null, now)
          ? 1
          : 0,
        live.last_changed ?? null,
        live.last_updated ?? null,
        live.last_reported ?? null,
        JSON.stringify(live.attributes ?? {}),
        entityId,
      )
    }
    setMeta(db, { state_fetched_at: now.toISOString() })
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * In-memory materialize (no areas/meta) for tests and ad-hoc use. Production
 * persistence goes through buildDb. Kept so unit tests don't need a temp file.
 */
export function materialize(
  db: Db,
  entities: CatalogEntity[],
  states: Map<string, LiveState>,
  policy: Policy,
): void {
  db.exec(SCHEMA)
  db.exec('BEGIN')
  try {
    db.exec('DELETE FROM entities; DELETE FROM entities_fts;')
    writeEntities(db, entities, states, policy)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

// ── Meta + readers (reconstruct the in-memory shapes from the DB) ─────────────

export function setMeta(db: Db, kv: Record<string, string>): void {
  const ins = db.prepare(
    'INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  )
  for (const [k, v] of Object.entries(kv)) ins.run(k, v)
}

export interface DbMeta {
  catalog_refreshed_at: string
  catalog_ttl_s: number
  state_fetched_at: string
  state_ttl_s: number
  ha_url: string
  entity_count: number
  exposure_count: number
}

export function readMeta(db: Db): DbMeta | null {
  // Tolerate an unbuilt DB (cold start / read-only handle): no schema yet → null.
  const has = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
    .get() as unknown
  if (!has) return null
  const rows = db.prepare('SELECT key,value FROM meta').all() as { key: string; value: string }[]
  if (rows.length === 0) return null
  const m = new Map(rows.map((r) => [r.key, r.value]))
  const get = (k: string) => m.get(k) ?? ''
  return {
    catalog_refreshed_at: get('catalog_refreshed_at'),
    catalog_ttl_s: Number(get('catalog_ttl_s')) || 0,
    state_fetched_at: get('state_fetched_at'),
    state_ttl_s: Number(get('state_ttl_s')) || 0,
    ha_url: get('ha_url'),
    entity_count: Number(get('entity_count')) || 0,
    exposure_count: Number(get('exposure_count')) || 0,
  }
}

export function loadEntities(db: Db): CatalogEntity[] {
  const rows = db
    .prepare(
      `SELECT entity_id,domain,name,aliases,area_id,area,floor,device_class,unit,platform,entity_category,exposed,context
       FROM entities ORDER BY entity_id`,
    )
    .all() as Record<string, unknown>[]
  return rows.map((r) => ({
    entity_id: r.entity_id as string,
    name: r.name as string,
    domain: r.domain as string,
    aliases: JSON.parse((r.aliases as string) || '[]') as string[],
    area_id: (r.area_id as string | null) ?? null,
    area: (r.area as string | null) ?? null,
    floor: (r.floor as string | null) ?? null,
    device_class: (r.device_class as string | null) ?? null,
    unit: (r.unit as string | null) ?? null,
    platform: (r.platform as string | null) ?? null,
    entity_category: (r.entity_category as string | null) ?? null,
    exposed: (r.exposed as number) === 1,
    context:
      r.context != null ? (JSON.parse(r.context as string) as CatalogEntity['context']) : null,
  }))
}

export function loadAreas(db: Db): Catalog['areas'] {
  const rows = db.prepare('SELECT area_id,name,floor FROM areas').all() as {
    area_id: string
    name: string
    floor: string | null
  }[]
  const out: Catalog['areas'] = {}
  for (const r of rows) out[r.area_id] = { name: r.name, floor: r.floor ?? null }
  return out
}

export function loadStates(db: Db): Map<string, LiveState> {
  const rows = db
    .prepare('SELECT entity_id,state,last_changed,last_updated,last_reported,attrs FROM entities')
    .all() as Record<string, unknown>[]
  const out = new Map<string, LiveState>()
  for (const r of rows) {
    if (r.state == null) continue // never stored a state for this entity
    out.set(r.entity_id as string, {
      state: r.state as string,
      last_changed: (r.last_changed as string | null) ?? null,
      last_updated: (r.last_updated as string | null) ?? null,
      last_reported: (r.last_reported as string | null) ?? null,
      attributes: JSON.parse((r.attrs as string) || '{}'),
    })
  }
  return out
}

// ── Index strategy ────────────────────────────────────────────────────────────
//
// FTS5 over five columns with the `trigram` tokenizer (case-insensitive
// SUBSTRING matching — what sloppy entity search needs). entity_id is indexed
// AS TEXT (separators → spaces) so domain words like "light" in
// `light.front_porch` are searchable — the gap the eval found.
//
// RANKING is bm25, computed IN SQL with field weights (name ≫ id ≫ area). It
// ranks well on a real corpus of several hundred entities (a room's light first for
// the room's name, lights above the automations that mention them). (An earlier 4-row
// probe showed bm25≈0; that was the IDF=0 degeneracy when half the corpus
// matches — not a trigram defect. No JS reranking needed.)
//
// Short tokens (<3 chars, e.g. the "x" in "car a") cannot be trigram-indexed,
// so they are an exact SEGMENT post-filter — a FILTER trigram can't express, not
// a rerank. That's what discriminates car_a from car_b.
//
// bm25 weights, in FTS column order: entity_id(0,unindexed), eid_text, name,
// aliases, area, device_class.
const BM25 = 'bm25(entities_fts, 0.0, 5.0, 10.0, 8.0, 4.0, 3.0)'
const TRIGRAM_MIN = 3

/** entity_id → searchable text: separators become spaces so segments are words. */
export function eidText(entityId: string): string {
  return entityId.replace(/[._-]+/g, ' ')
}

/** Lowercased segments of an entity, for exact short-token matching. */
export function segmentsOf(entityId: string, name: string): Set<string> {
  const segs = new Set<string>()
  for (const s of entityId.toLowerCase().split(/[^a-z0-9]+/)) if (s) segs.add(s)
  for (const s of name.toLowerCase().split(/[^a-z0-9]+/)) if (s) segs.add(s)
  return segs
}

// ── Tokenization ────────────────────────────────────────────────────────────

export interface Tokens {
  /** ≥3 chars: trigram-searchable. */
  long: string[]
  /** <3 chars: applied as exact segment filters (trigram can't index them). */
  short: string[]
}

/** Split a free-text query into long (FTS) and short (segment-filter) tokens. */
export function tokenize(query: string): Tokens {
  const parts = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  return {
    long: parts.filter((t) => t.length >= TRIGRAM_MIN),
    short: parts.filter((t) => t.length < TRIGRAM_MIN),
  }
}

/**
 * Ranked entity_ids for the long tokens (AND-combined substring match, bm25
 * field-weighted). Returns [] when nothing matches. Tokens are bound as a data
 * parameter, never interpolated — injection-safe.
 */
export function ftsRank(db: Db, longTokens: string[]): string[] {
  if (longTokens.length === 0) return []
  const expr = longTokens.map((t) => `"${t}"`).join(' AND ')
  // bm25-ranked recall (best first); entity_id tiebreak for determinism.
  const rows = db
    .prepare(
      `SELECT entity_id FROM entities_fts WHERE entities_fts MATCH ? ORDER BY ${BM25}, entity_id`,
    )
    .all(expr) as { entity_id: string }[]
  return rows.map((r) => r.entity_id)
}

export interface FindFilters {
  area?: string | undefined
  domain?: string | undefined
  deviceClass?: string | undefined
  state?: string | undefined
  below?: number | undefined
  above?: number | undefined
  /** Restrict to exposed entities (the readable base). */
  exposedOnly?: boolean | undefined
}

/**
 * `find`: optional FTS text rank ∩ structured/state predicates ∩ short-token
 * segment filter. Query present → FTS rank order (then entity_id tiebreak);
 * else entity_id order. Pipeline:
 *   long tokens  → FTS candidate ids (AND)         [SQL]
 *   structured   → domain/area/device_class/exposed [SQL]
 *   state        → exact / numeric below|above      [SQL, snapshot]
 *   short tokens → exact segment membership          [JS]
 */
export function find(
  db: Db,
  query: string | undefined,
  filters: FindFilters = {},
  limit?: number,
): EntityRow[] {
  const where: string[] = []
  const named: Record<string, SQLInputValue> = {}
  if (filters.exposedOnly) where.push('exposed = 1')
  if (filters.domain) {
    where.push('domain = :domain')
    named.domain = filters.domain
  }
  if (filters.area) {
    where.push('lower(area) = lower(:area)')
    named.area = filters.area
  }
  if (filters.deviceClass) {
    where.push('lower(device_class) = lower(:dc)')
    named.dc = filters.deviceClass
  }
  if (filters.state) {
    where.push('lower(state) = lower(:state)')
    named.state = filters.state
  }
  if (filters.below !== undefined) {
    where.push('state_num IS NOT NULL AND state_num < :below')
    named.below = filters.below
  }
  if (filters.above !== undefined) {
    where.push('state_num IS NOT NULL AND state_num > :above')
    named.above = filters.above
  }

  const tok = query?.trim() ? tokenize(query) : { long: [], short: [] }
  let rank: Map<string, number> | null = null
  let positional: SQLInputValue[] = []
  if (tok.long.length) {
    const recall = ftsRank(db, tok.long) // bm25 order
    if (recall.length === 0) return [] // text query matched nothing
    rank = new Map(recall.map((id, i) => [id, i]))
    where.push(`entity_id IN (${recall.map(() => '?').join(',')})`)
    positional = recall
  }

  const sql = `SELECT * FROM entities${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
  let rows = db.prepare(sql).all(named, ...positional) as unknown as EntityRow[]

  if (tok.short.length) {
    rows = rows.filter((r) => {
      const segs = segmentsOf(r.entity_id, r.name)
      return tok.short.every((t) => segs.has(t))
    })
  }

  if (rank) {
    // Preserve bm25 rank order through the structured/short-token filters.
    rows.sort((a, b) => (rank.get(a.entity_id) ?? 1e9) - (rank.get(b.entity_id) ?? 1e9))
  } else {
    // No long token to rank on (empty or short-only query) → entity_id order.
    rows.sort((a, b) => a.entity_id.localeCompare(b.entity_id))
  }
  return limit && limit > 0 ? rows.slice(0, limit) : rows
}

// ── View runner (SQL lenses) ────────────────────────────────────────────────

/**
 * Cheap pre-check for a friendly error — NOT the security boundary. In SQLite a
 * single statement starting with SELECT cannot mutate data (no data-modifying
 * CTEs). A `WITH … DELETE` would pass this, so production views must run on a
 * read-only connection (`openDb(path,{readOnly:true})`). We deliberately do not
 * keyword-blacklist (false-positives on literals like 'update_available').
 */
export function assertReadOnlySelect(sql: string): void {
  // Strip line/block comments for the structural checks only (SQLite ignores them
  // at parse time). Views open with a doc comment + `-- @param` lines, so the
  // leading-keyword test must see past them. The executed SQL is unchanged.
  const s = sql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .trim()
    .replace(/;\s*$/, '')
  if (s.includes(';')) throw new Error('view must be a single statement')
  if (!/^(select|with)\b/i.test(s)) throw new Error('view must be a SELECT (or WITH … SELECT)')
}

/** Run a view SQL with named params. Read-only, single statement, capped. */
export function runView(
  db: Db,
  sql: string,
  params: Record<string, SQLInputValue> = {},
  maxRows = 500,
): Record<string, unknown>[] {
  assertReadOnlySelect(sql)
  // Step the statement and stop at the cap rather than .all() then slice. The caller
  // writes this SQL, and an unbounded result (a recursive CTE with no LIMIT) was built
  // in memory in full before the cap applied. This bounds a query that STREAMS rows.
  // It does not bound one that must finish before its first row (ORDER BY or an
  // aggregate over an unbounded set): node:sqlite has no interrupt or progress hook,
  // so a deadline there needs the query moved to a worker.
  const rows: Record<string, unknown>[] = []
  for (const row of db.prepare(sql).iterate(params)) {
    rows.push(row as Record<string, unknown>)
    if (rows.length >= maxRows) break
  }
  return rows
}
