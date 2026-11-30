// Runtime assembly shared by commands. Owns the single writable DB handle for
// the invocation (lazy-opened, memoized, closed by the CLI wrapper). Kept
// injectable so command logic is unit-testable without a live HA.

import { mkdirSync } from 'node:fs'
import {
  catalogAgeS,
  dbPath,
  ensureCatalogFresh,
  ensureStateFresh,
  isStateStale,
  type StateResult,
  stateAgeS,
} from '../core/catalog.js'
import { type ResolvedConfig, resolveConfig } from '../core/config.js'
import { type Db, openDb } from '../core/db.js'
import { HaRest } from '../core/ha-rest.js'
import {
  type FetchStatisticsOptions,
  fetchRegistrySnapshot,
  fetchStatistics,
  type HaRegistrySnapshot,
  type StatisticsResult,
} from '../core/ha-ws.js'

type StatsArgs = Omit<FetchStatisticsOptions, 'haUrl' | 'token'>

import type { Policy } from '../core/policy.js'
import type { Catalog, LiveState, ReadEnvelope } from '../lib/types.js'

// NOTE: there is deliberately no `url`/`token` here. The connection target is
// NOT agent-overridable on the command line (Safety guarantee #2): the CLI is
// the sole token-holder and the agent can never repoint it. Connection facts
// come only from env/config.yaml via resolveConfig(); injecting a config for
// tests/embedding goes through RuntimeOverrides.config, not a CLI flag. The
// `--url`/`--token` rejection is pinned by cli.test.ts.
//
// Two-token seam: the REST client (data plane — states, logbook, history, and the
// service call a write makes) always uses the standard, non-admin `config.token`.
// The admin-gated WS registry/exposure fetch (`fetchSnapshot`) uses
// `config.adminToken` when set, falling back to `config.token` for single-token
// setups. It is the sole place the admin token is consumed. Its callers: catalog
// refresh, and `actions` / `run`, which check exposure live before acting.
export interface CommonOptions {
  view?: string | undefined
  /** Force a fast-clock state re-pull before serving (freshness guarantee). */
  fresh?: boolean | undefined
}

export interface Runtime {
  config: ResolvedConfig
  policy: Policy
  rest: HaRest
  fetchSnapshot: () => Promise<HaRegistrySnapshot>
  /** Recorder long-term statistics (numeric anomaly/trend). Non-admin read on
   *  the standard token. */
  fetchStats: (args: StatsArgs) => Promise<StatisticsResult>
  /** Open (lazily) the writable persistent DB for this invocation. */
  db: () => Db
  /** Reconstruct the catalog from the DB (SWR slow clock). */
  ensure: () => Promise<{ catalog: Catalog; stale: boolean; refreshTriggered: boolean }>
  /** Fast-clock state snapshot; re-pulls when stale or when {fresh:true}. */
  states: (opts?: { fresh?: boolean }) => Promise<Map<string, LiveState>>
  /** Age/staleness of the last state snapshot served (for the envelope). */
  stateInfo: () => { ageS: number; stale: boolean } | null
  /** Close the DB handle. Called by the CLI wrapper after each command. */
  close: () => void
  /** How long `run` waits for a script to finish (default: see actions.ts). */
  runTimeoutMs?: number | undefined
}

export interface RuntimeOverrides {
  config?: ResolvedConfig
  rest?: HaRest
  fetchSnapshot?: () => Promise<HaRegistrySnapshot>
  fetchStats?: (args: StatsArgs) => Promise<StatisticsResult>
  spawnRefresh?: (config: { haUrl: string; homeDir: string }) => void
  /** Inject a DB handle (tests use an in-memory db). */
  db?: Db
  /** How long `run` waits for a script to finish (tests shorten it). */
  runTimeoutMs?: number
}

export function buildRuntime(opts: CommonOptions, overrides: RuntimeOverrides = {}): Runtime {
  const config = overrides.config ?? resolveConfig()
  const policy = config.policy
  const rest = overrides.rest ?? new HaRest({ haUrl: config.haUrl, token: config.token })
  const fetchSnapshot =
    overrides.fetchSnapshot ??
    (() => fetchRegistrySnapshot({ haUrl: config.haUrl, token: config.adminToken ?? config.token }))
  const fetchStats =
    overrides.fetchStats ??
    ((args: StatsArgs) => fetchStatistics({ haUrl: config.haUrl, token: config.token, ...args }))

  // Single writable DB handle per invocation (WAL); the read-only `view`
  // connection is opened separately by the view command.
  let handle: Db | undefined = overrides.db
  const db = () => {
    if (!handle) {
      // The home dir only exists after `casita init`, which an env-configured setup
      // never runs. SQLite creates the file, not its directory.
      mkdirSync(config.homeDir, { recursive: true })
      handle = openDb(dbPath(config.homeDir))
    }
    return handle
  }
  const close = () => {
    if (handle && !overrides.db) {
      handle.close() // never close an injected (test-owned) handle
      handle = undefined
    }
  }

  const deps = () => ({
    config,
    db: db(),
    fetchSnapshot,
    fetchStates: () => rest.states(),
    ...(overrides.spawnRefresh ? { spawnRefresh: overrides.spawnRefresh } : {}),
  })

  const ensure = () => ensureCatalogFresh(deps())

  // Memoize the state result within an invocation; re-run if a later caller
  // demands {fresh} but the memoized result wasn't forced.
  let statePromise: Promise<StateResult> | undefined
  let forced = false
  let lastInfo: { ageS: number; stale: boolean } | null = null
  const states = (o: { fresh?: boolean } = {}) => {
    const wantFresh = o.fresh ?? opts.fresh ?? false
    if (!statePromise || (wantFresh && !forced)) {
      forced = wantFresh
      statePromise = ensureStateFresh(deps(), { force: wantFresh }).then((r) => {
        lastInfo = { ageS: r.ageS, stale: r.stale }
        return r
      })
    }
    return statePromise.then((r) => r.states)
  }
  const stateInfo = () => lastInfo

  return {
    config,
    policy,
    rest,
    fetchSnapshot,
    fetchStats,
    db,
    ensure,
    states,
    stateInfo,
    close,
    runTimeoutMs: overrides.runTimeoutMs,
  }
}

/**
 * Build the standard read envelope. `--view` is applied by the caller. State age
 * defaults to the snapshot's timestamp (from catalog meta); pass `state` to
 * override after a forced/failed refresh (e.g. age 0 right after `--fresh`).
 */
export function readEnvelope(
  config: { haUrl: string },
  catalog: Catalog | null,
  result: unknown,
  state?: { ageS: number; stale: boolean } | null,
): ReadEnvelope {
  const ha: ReadEnvelope['ha'] = {
    url: config.haUrl,
    ts: new Date().toISOString(),
    catalog_age_s: catalog ? catalogAgeS(catalog) : null,
  }
  if (state || catalog) {
    ha.state_age_s = state ? state.ageS : catalog ? stateAgeS(catalog) : null
    const stale = state ? state.stale : catalog ? isStateStale(catalog) : undefined
    if (stale !== undefined) ha.state_stale = stale
  }
  return { ha, result }
}
