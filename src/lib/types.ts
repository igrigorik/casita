// Shared domain types for the Casita HA adapter.

/** Resolved per-entity editorial context (persisted as JSON in entities.context).
 *  See core/context.ts. `text` is advisory; `normal_states` is a deterministic
 *  list of states that are NORMAL (non-alerting) for this entity, so the attention
 *  lenses treat them as non-issues -- the monitoring sense of "normal", i.e. the
 *  opposite of "alert", not "every state this entity can hold". */
export interface ContextValue {
  text?: string
  normal_states?: string[]
  /** Optional cadence guard for a deep-sleep / periodic reporter. When set, a
   *  normal_state is muted ONLY while the entity reported within this many hours;
   *  silent longer ⇒ it surfaces (a dead sensor can't hide behind a benign state).
   *  Omit for dormant devices whose silence is expected indefinitely (a printer
   *  that may stay off for weeks). See isNormalState. */
  max_silence_h?: number
}

/**
 * A normalized, slow-moving catalog record. Built from HA registries + exposure
 * at refresh time and persisted in the SQLite catalog (casita.db). Stores HA FACTS ONLY — no
 * policy verdicts. `read_allowed`/`write_allowed` are derived live at query time
 * from the current policy, so editing policy takes effect without a refresh.
 * Deliberately excludes volatile state (`state`, `last_changed`) — joined live.
 */
export interface CatalogEntity {
  entity_id: string
  name: string
  domain: string
  aliases: string[]
  area_id: string | null
  area: string | null
  floor: string | null
  device_class: string | null
  unit: string | null
  platform: string | null
  /** HA entity category: 'config' | 'diagnostic' | null (a normal entity). Lets
   * exposure audits flag diagnostic/config entities that shouldn't be exposed. */
  entity_category: string | null
  /** True when HA Assist exposure (`conversation`) is enabled for this entity. */
  exposed: boolean
  /** Editorial context resolved from context.yaml at refresh; null when no rule
   *  matches. Slow-clock (rebuilt each refresh), persisted in entities.context. */
  context: ContextValue | null
}

/** The persisted catalog blob (structure only). */
export interface Catalog {
  meta: {
    refreshed_at: string
    ttl_s: number
    /** Fast-clock: when the state snapshot was last fetched, and its TTL. */
    state_refreshed_at: string
    state_ttl_s: number
    ha_url: string
    entity_count: number
    exposure_count: number
  }
  areas: Record<string, { name: string; floor: string | null }>
  entities: CatalogEntity[]
}

/** Live state slice joined onto a catalog entity at read time. */
export interface LiveState {
  state: string
  last_changed: string | null
  last_updated: string | null
  /** HA liveness heartbeat: bumped on EVERY integration write, even when state and
   *  attributes are unchanged (HA ≥2024.8). The only timestamp that separates
   *  "alive but value-stable" from "frozen / gone silent". */
  last_reported: string | null
  attributes: Record<string, unknown>
}

/** A catalog entity joined with its live state — the unit a read command emits. */
export interface EntityView extends CatalogEntity {
  state: string | null
  last_changed: string | null
}

/** Success envelope returned by read commands. `--view` projects over this whole object. */
export interface ReadEnvelope {
  ha: {
    url: string
    ts: string
    /** Age of the structural catalog (slow clock). */
    catalog_age_s: number | null
    /** Age of the state snapshot (fast clock); null when the result used no state. */
    state_age_s?: number | null
    /** True when the served state snapshot is past its TTL (refresh failed/declined). */
    state_stale?: boolean
  }
  result: unknown
}
