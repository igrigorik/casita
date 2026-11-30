// Search: a thin facade over the PERSISTENT SQLite mirror (see db.ts). The FTS
// index and state snapshot already live in the DB (built by `catalog refresh`),
// so search is a pure DB read — no per-call rebuild, no HA round-trip. Text
// relevance is FTS5(trigram) substring matching with bm25 field weighting;
// structured + state predicates run in SQL. Results are restricted to the
// exposed (readable) base via `exposedOnly`; finer policy read-deny is applied
// by the caller. Rows map straight back to EntityViews.

import type { EntityView } from '../lib/types.js'
import { type Db, type EntityRow, type FindFilters, find } from './db.js'

export interface SearchFilters {
  area?: string | undefined
  domain?: string | undefined
  deviceClass?: string | undefined
  /** Exact (case-insensitive) match on the live state string, e.g. "on". */
  state?: string | undefined
  /** Numeric live-state predicates. */
  below?: number | undefined
  above?: number | undefined
}

/** EntityRow (DB shape) → EntityView (the unit a read command emits). */
export function rowToView(r: EntityRow): EntityView {
  return {
    entity_id: r.entity_id,
    name: r.name,
    domain: r.domain,
    aliases: JSON.parse(r.aliases || '[]') as string[],
    area_id: r.area_id,
    area: r.area,
    floor: r.floor,
    device_class: r.device_class,
    unit: r.unit,
    platform: r.platform,
    entity_category: r.entity_category,
    exposed: r.exposed === 1,
    context: r.context != null ? (JSON.parse(r.context) as EntityView['context']) : null,
    state: r.state,
    last_changed: r.last_changed,
  }
}

/**
 * Search the persisted DB: structured filter ∩ FTS text rank ∩ state filter ∩
 * short-token segment filter (all in db.find). Restricted to exposed entities;
 * the caller applies any finer policy read-deny. Rank order when a query is
 * present, else entity_id order.
 */
export function searchCatalog(
  db: Db,
  query: string | undefined,
  filters: SearchFilters = {},
): EntityView[] {
  const dbFilters: FindFilters = {
    area: filters.area,
    domain: filters.domain,
    deviceClass: filters.deviceClass,
    state: filters.state,
    below: filters.below,
    above: filters.above,
    exposedOnly: true,
  }
  return find(db, query, dbFilters).map(rowToView)
}
