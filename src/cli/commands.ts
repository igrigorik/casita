// Read + meta command logic. Each returns a plain envelope object; the CLI
// wrapper applies `--view` and hands it to incur for rendering. Every command
// that emits entity data filters to readable (exposed ∩ policy) in code,
// derived live from the current policy (defense in depth).

import {
  assertReadable,
  dbPath,
  loadCatalog,
  readableEntities,
  refreshCatalog,
} from '../core/catalog.js'
import { resolveConfigNoToken, tryResolveAdminToken, tryResolveToken } from '../core/config.js'
import { openDb, runView } from '../core/db.js'
import { HaRest } from '../core/ha-rest.js'
import { fetchRegistrySnapshot } from '../core/ha-ws.js'
import { type LogbookScope, sanitizeLogbook } from '../core/logbook.js'
import {
  EMPTY_POLICY,
  evaluateWrite,
  isReadAllowed,
  type Policy,
  starterConfigYaml,
} from '../core/policy.js'
import { type SearchFilters, searchCatalog } from '../core/search.js'
import { CasitaError, ErrorCodes } from '../lib/errors.js'
import type { Catalog, EntityView } from '../lib/types.js'
import { type Runtime, readEnvelope } from './runtime.js'
import { bindParams, listViews, resolveSqlSource } from './sql-view.js'
import { attributeShares, summarizeAnomaly, summarizeTrend } from './stats.js'

/**
 * Scaffold ~/.casita/config.yaml with a conservative starter policy. NEVER writes
 * a token — only the token_env indirection. Returns guidance, not an envelope.
 *
 * It creates a config and never replaces one: there is deliberately no overwrite
 * option. config.yaml is the operator's statement of where the tokens may be sent
 * and what may be read, and the caller of this CLI may be the agent it constrains.
 * An overwrite would let one command repoint both tokens at another host and reset
 * the policy to the starter. Changing an existing config means editing the file.
 */
export async function runInit(opts: {
  url?: string | undefined
  homeDir?: string | undefined
}): Promise<{ created: boolean; path: string; next_steps: string[] }> {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')
  const homeDir = opts.homeDir ?? process.env.CASITA_HOME ?? join(homedir(), '.casita')
  const path = join(homeDir, 'config.yaml')
  mkdirSync(homeDir, { recursive: true })
  const url = opts.url ?? 'http://homeassistant.local:8123'
  try {
    // 'wx' = create-or-fail in one step, so a config that appears between a check
    // and the write is still never replaced.
    writeFileSync(path, starterConfigYaml(url), { flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    throw new CasitaError(
      ErrorCodes.CONFIG_INVALID,
      `${path} already exists and casita init never replaces a config. Edit the file to change it.`,
    )
  }
  return {
    created: true,
    path,
    next_steps: [
      `Set ha_url in ${path} to your reachable HA URL (Tailscale/MagicDNS recommended).`,
      'Export your HA long-lived token as $CASITA_HA_TOKEN (never store it in the file).',
      'Run: casita doctor   # verifies config, token, reachability, policy',
      'Run: casita catalog refresh   # import registries + exposure',
    ],
  }
}

export async function runCatalogRefresh(rt: Runtime) {
  const catalog = await refreshCatalog(
    rt.config,
    { fetchSnapshot: rt.fetchSnapshot, fetchStates: () => rt.rest.states() },
    rt.db(),
  )
  return readEnvelope(rt.config, catalog, {
    refreshed: true,
    entity_count: catalog.meta.entity_count,
    exposure_count: catalog.meta.exposure_count,
    readable_count: readableEntities(catalog, rt.policy).length,
    areas: Object.keys(catalog.areas).length,
  })
}

function compact(v: EntityView) {
  return {
    entity_id: v.entity_id,
    name: v.name,
    domain: v.domain,
    area: v.area,
    device_class: v.device_class,
    unit: v.unit,
    state: v.state,
  }
}

export async function runCatalogDump(rt: Runtime) {
  const { catalog } = await rt.ensure()
  const states = await rt.states()
  const views = readableEntities(catalog, rt.policy).map((e) => {
    const live = states.get(e.entity_id)
    return compact({ ...e, state: live?.state ?? null, last_changed: live?.last_changed ?? null })
  })
  return readEnvelope(rt.config, catalog, { count: views.length, entities: views }, rt.stateInfo())
}

export interface FindArgs extends SearchFilters {
  query?: string | undefined
  limit?: number | undefined
  fresh?: boolean | undefined
}

export async function runFind(rt: Runtime, args: FindArgs) {
  const { catalog } = await rt.ensure()
  const filters: SearchFilters = {
    area: args.area,
    domain: args.domain,
    deviceClass: args.deviceClass,
    state: args.state,
    below: args.below,
    above: args.above,
  }
  // Plain metadata search reads the persisted snapshot (no HA call). Refresh the
  // fast clock when a state-dependent predicate is used OR --fresh is explicitly
  // requested — otherwise a point-in-time `find --fresh` would silently serve the
  // stale snapshot (and report it stale), defeating the flag's whole purpose.
  const usesState = args.state != null || args.below != null || args.above != null
  if (usesState || args.fresh) await rt.states(args.fresh ? { fresh: true } : {})
  let hits = searchCatalog(rt.db(), args.query, filters).filter((v) =>
    isReadAllowed({ exposed: v.exposed, entityId: v.entity_id, policy: rt.policy }),
  )
  if (args.limit && args.limit > 0) hits = hits.slice(0, args.limit)
  return readEnvelope(
    rt.config,
    catalog,
    { count: hits.length, entities: hits.map(compact) },
    rt.stateInfo(),
  )
}

export async function runState(rt: Runtime, entityId: string) {
  const { catalog } = await rt.ensure()
  const entity = assertReadable(catalog, entityId, rt.policy) // throws READ_NOT_ALLOWED / ENTITY_UNKNOWN
  // Serve from the snapshot (re-pulls if stale or --fresh), so age is honest.
  const states = await rt.states()
  const live = states.get(entityId)
  return readEnvelope(
    rt.config,
    catalog,
    {
      ...entity,
      state: live?.state ?? null,
      last_changed: live?.last_changed ?? null,
      attributes: live?.attributes ?? {},
    },
    rt.stateInfo(),
  )
}

export async function runArea(rt: Runtime, areaName: string) {
  const { catalog } = await rt.ensure()
  const exists = Object.values(catalog.areas).some(
    (a) => a.name.toLowerCase() === areaName.toLowerCase(),
  )
  if (!exists) {
    throw new CasitaError(
      ErrorCodes.AREA_UNKNOWN,
      `Unknown area: ${areaName}. Known areas: ${Object.values(catalog.areas)
        .map((a) => a.name)
        .sort()
        .join(', ')}`,
    )
  }
  const hits = searchCatalog(rt.db(), undefined, { area: areaName }).filter((v) =>
    isReadAllowed({ exposed: v.exposed, entityId: v.entity_id, policy: rt.policy }),
  )
  return readEnvelope(
    rt.config,
    catalog,
    { area: areaName, count: hits.length, entities: hits.map(compact) },
    rt.stateInfo(),
  )
}

export interface ViewCmdArgs {
  source: string
  params: Record<string, string>
  fresh?: boolean | undefined
  limit?: number | undefined
}

/**
 * Run a read-only SQL lens over the DB. Selection layer (the SELECT picks rows);
 * `--view` JMESPath is the orthogonal projection layer applied by the wrapper.
 *
 * Freshness: ensure() keeps the slow clock (structure) current (SWR); states()
 * commits a fresh fast-clock snapshot into the writable handle before we read.
 * The query then runs on a SEPARATE read-only connection — the WAL snapshot it
 * sees is the just-committed state, and that RO handle is the mutation boundary
 * (a `WITH … DELETE` that slips past assertReadOnlySelect still cannot write).
 */
export async function runViewCmd(rt: Runtime, args: ViewCmdArgs) {
  const { sql, source } = resolveSqlSource(args.source)
  const bound = bindParams(sql, args.params)
  const { catalog } = await rt.ensure()
  await rt.states(args.fresh ? { fresh: true } : {}) // commit fresh state cols before the RO read
  const cap = args.limit && args.limit > 0 ? args.limit : 500
  const ro = openDb(dbPath(rt.config.homeDir), { readOnly: true })
  let rows: Record<string, unknown>[]
  try {
    rows = runView(ro, sql, bound, cap)
  } catch (err) {
    if (err instanceof CasitaError) throw err
    throw new CasitaError(ErrorCodes.VIEW_ERROR, `view: ${(err as Error).message}`)
  } finally {
    ro.close()
  }
  return readEnvelope(
    rt.config,
    catalog,
    { view: source, count: rows.length, truncated: rows.length >= cap, rows },
    rt.stateInfo(),
  )
}

/** Enumerate prebaked SQL views (alias + doc + default params) for discovery. */
export function runViewList() {
  return { views: listViews() }
}

export interface StatsOptions {
  ids: string[]
  deviceClass?: string | undefined
  platform?: string | undefined
  days: number
  period: 'hour' | '5minute' | 'day'
  trend: boolean
}

// Cap to keep a single scan bounded (each id is a recorder series per window).
const MAX_STATS = 60
const DAY_MS = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

/**
 * Numeric statistics over HA's recorder history. Two lenses on one substrate:
 *   - default (anomaly): current vs flat + same-hour-of-day baseline over --days.
 *   - --trend: recent window vs prior window, with attribution across the set.
 * Selection is explicit ids OR a --class/--platform filter resolved against the
 * READABLE catalog (exposure-gated, same as every other read). Entities lacking
 * recorder stats surface as no_baseline rather than being silently dropped.
 */
export async function runStats(rt: Runtime, opts: StatsOptions) {
  const { catalog } = await rt.ensure()
  const readable = readableEntities(catalog, rt.policy)
  const readableIds = new Set(readable.map((e) => e.entity_id))

  let ids: string[]
  if (opts.ids.length) {
    const denied = opts.ids.filter((id) => !readableIds.has(id))
    if (denied.length) {
      throw new CasitaError(
        ErrorCodes.READ_NOT_ALLOWED,
        `stats: not readable (unexposed or unknown): ${denied.join(', ')}`,
      )
    }
    ids = opts.ids
  } else if (opts.deviceClass || opts.platform) {
    ids = readable
      .filter(
        (e) =>
          (!opts.deviceClass || e.device_class === opts.deviceClass) &&
          (!opts.platform || e.platform === opts.platform),
      )
      .map((e) => e.entity_id)
  } else {
    throw new CasitaError(
      ErrorCodes.INVALID_INPUT,
      'stats: specify entity ids, --class <device_class>, or --platform <platform>',
    )
  }
  if (!ids.length) {
    throw new CasitaError(ErrorCodes.INVALID_INPUT, 'stats: no matching readable entities')
  }
  if (ids.length > MAX_STATS) {
    throw new CasitaError(
      ErrorCodes.INVALID_INPUT,
      `stats: ${ids.length} entities exceeds the ${MAX_STATS} cap; narrow with --class/--platform or explicit ids`,
    )
  }

  const now = Date.now()
  const windows = opts.trend
    ? [
        { start: iso(now - opts.days * DAY_MS), end: iso(now) },
        { start: iso(now - 2 * opts.days * DAY_MS), end: iso(now - opts.days * DAY_MS) },
      ]
    : [{ start: iso(now - opts.days * DAY_MS), end: iso(now) }]
  const res = await rt.fetchStats({ statisticIds: ids, windows, period: opts.period })

  if (opts.trend) {
    const stats = ids.map((id) => {
      const meta = res.meta.get(id)
      return summarizeTrend(
        id,
        meta?.unit ?? null,
        meta?.has_sum ? 'sum' : 'mean',
        res.windows[0]?.get(id) ?? [],
        res.windows[1]?.get(id) ?? [],
      )
    })
    const ranked = attributeShares(stats)
    return readEnvelope(
      rt.config,
      catalog,
      { mode: 'trend', days: opts.days, count: ranked.length, stats: ranked },
      rt.stateInfo(),
    )
  }

  const stats = ids
    .map((id) => {
      const meta = res.meta.get(id)
      return summarizeAnomaly(id, meta?.unit ?? null, res.windows[0]?.get(id) ?? [], now)
    })
    // Most anomalous (by hour-of-day deviation) first; no_baseline / flat sink.
    .sort((a, b) => Math.abs(b.dev_hour ?? -1) - Math.abs(a.dev_hour ?? -1))
  return readEnvelope(
    rt.config,
    catalog,
    { mode: 'anomaly', days: opts.days, period: opts.period, count: stats.length, stats },
    rt.stateInfo(),
  )
}

export async function runOverview(rt: Runtime) {
  const { catalog } = await rt.ensure()
  const states = await rt.states()
  const entities = readableEntities(catalog, rt.policy)
  const byArea = new Map<
    string,
    { area: string; count: number; on: number; domains: Set<string> }
  >()
  for (const e of entities) {
    const areaName = e.area ?? '(no area)'
    const live = states.get(e.entity_id)
    const bucket = byArea.get(areaName) ?? { area: areaName, count: 0, on: 0, domains: new Set() }
    bucket.count++
    bucket.domains.add(e.domain)
    if (live && (live.state === 'on' || live.state === 'playing' || live.state === 'open'))
      bucket.on++
    byArea.set(areaName, bucket)
  }
  const areas = [...byArea.values()]
    .sort((a, b) => a.area.localeCompare(b.area))
    .map((b) => ({ area: b.area, entities: b.count, active: b.on, domains: [...b.domains].sort() }))
  const unavailable = entities.filter((e) => {
    const s = states.get(e.entity_id)?.state
    return s === 'unavailable' || s === 'unknown'
  }).length
  return readEnvelope(
    rt.config,
    catalog,
    { readable_entities: entities.length, areas, unavailable },
    rt.stateInfo(),
  )
}

function logbookScope(catalog: Catalog, policy: Policy): LogbookScope {
  const readable = new Set(readableEntities(catalog, policy).map((e) => e.entity_id))
  return {
    isReadable: (id) => readable.has(id),
    domains: new Set(catalog.entities.map((e) => e.domain)),
  }
}

/**
 * Activity log. One verb, two depths:
 *   - no target  -> house-wide logbook since the window (ambient "what happened").
 *   - an entity  -> that entity's state-transition history + its logbook (forensics).
 * `sinceHours` tunes depth in both modes. HA filters neither response by exposure, so
 * both go through sanitizeLogbook (see core/logbook.ts) before they are returned.
 */
export async function runLog(rt: Runtime, target: string | undefined, sinceHours: number) {
  const { catalog } = await rt.ensure()
  const since = new Date(Date.now() - sinceHours * 3600_000).toISOString()
  const scope = logbookScope(catalog, rt.policy)

  if (!target) {
    const logbook = sanitizeLogbook(await rt.rest.logbookAll(since), scope)
    return readEnvelope(rt.config, catalog, {
      scope: 'house',
      since,
      entry_count: logbook.length,
      logbook,
    })
  }

  assertReadable(catalog, target, rt.policy)
  const [history, rawLogbook] = await Promise.all([
    rt.rest.history(target, since),
    rt.rest.logbook(target, since),
  ])
  const logbook = sanitizeLogbook(rawLogbook, scope)
  const transitions = history.map((h) => ({
    state: h.state,
    at: h.last_changed ?? h.last_updated ?? null,
  }))
  return readEnvelope(rt.config, catalog, {
    scope: 'entity',
    entity_id: target,
    since,
    transition_count: transitions.length,
    transitions,
    logbook,
  })
}

export interface DoctorCheck {
  id: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
}

/**
 * Health check. Resolves config defensively so it can report a missing token /
 * unreachable HA as a failed check instead of throwing.
 */
export async function runDoctor(opts: { skipNetwork?: boolean }) {
  const checks: DoctorCheck[] = []
  let haUrl: string | undefined
  let homeDir: string | undefined
  let policy: Policy | undefined
  try {
    const base = resolveConfigNoToken({})
    haUrl = base.haUrl
    homeDir = base.homeDir
    policy = base.policy
    checks.push({ id: 'config-url', status: 'ok', detail: base.haUrl })

    // Policy health. Invalid → fail (reads AND writes disabled fail-closed). Writes
    // off is the starter's state and reports ok; the one warning is for writes opened
    // to every exposed script with no deny rule.
    if (base.policyError) {
      checks.push({
        id: 'policy',
        status: 'fail',
        detail: `invalid (reads + writes disabled until fixed): ${base.policyError}`,
      })
    } else {
      const w = base.policy.write
      const noDenyRules = w.denyDomains.length === 0 && w.denyEntities.length === 0
      const broad = w.allowPrefixes.some((p) => p === 'script.')
      if (w.allowPrefixes.length === 0) {
        checks.push({
          id: 'policy',
          status: 'ok',
          detail: 'read-only: no write allow_prefixes, so nothing can be run',
        })
      } else if (broad && noDenyRules) {
        checks.push({
          id: 'policy',
          status: 'warn',
          detail:
            'allow prefix "script." with no deny rules: every script exposed to Assist can be run',
        })
      } else {
        checks.push({
          id: 'policy',
          status: 'ok',
          detail: `${w.allowPrefixes.join(', ')} allowed; ${w.denyDomains.length + w.denyEntities.length} deny rules`,
        })
      }
    }
  } catch (err) {
    checks.push({ id: 'config-url', status: 'fail', detail: (err as Error).message })
  }

  const { token, tokenEnvName } = tryResolveToken({})
  checks.push(
    token
      ? { id: 'token', status: 'ok', detail: `present (${token.length} chars via ${tokenEnvName})` }
      : { id: 'token', status: 'fail', detail: `${tokenEnvName} not set` },
  )

  // Admin token (registry + exposure reads only: catalog refresh, actions, run).
  // Optional: absent ⇒ those reads fall back to the standard token, which must then
  // be admin-capable (the admin-scope probe below verifies that against live HA).
  const { adminToken, adminTokenEnvName } = tryResolveAdminToken({})
  checks.push({
    id: 'admin-token',
    status: 'ok',
    detail: adminToken
      ? `present (${adminToken.length} chars via ${adminTokenEnvName}); used only to read the registries and exposure list (catalog refresh, actions, run)`
      : `not set; catalog refresh, actions and run will use the standard token (must be admin). Set ${adminTokenEnvName} to keep the data plane non-admin`,
  })

  if (homeDir) {
    const catalog = loadCatalog(homeDir)
    if (!catalog) {
      checks.push({
        id: 'catalog',
        status: 'warn',
        detail: 'no catalog cache yet (run: casita catalog refresh)',
      })
    } else {
      const age = Math.round((Date.now() - Date.parse(catalog.meta.refreshed_at)) / 1000)
      const stale = age > catalog.meta.ttl_s
      checks.push({
        id: 'catalog',
        status: stale ? 'warn' : 'ok',
        detail: `${catalog.meta.entity_count} entities, ${catalog.meta.exposure_count} exposed, age ${age}s${stale ? ' (stale)' : ''}`,
      })

      // Access scope: how the current policy intersects HA exposure. FYI, plus a
      // warn when policy SUBTRACTS reads from what HA exposed (likely misconfig).
      const pol = policy ?? EMPTY_POLICY
      const exposed = catalog.entities.filter((e) => e.exposed)
      const readDenied = exposed
        .filter((e) => !isReadAllowed({ exposed: true, entityId: e.entity_id, policy: pol }))
        .map((e) => e.entity_id)
      const writable = exposed.filter((e) => evaluateWrite(e.entity_id, pol).allowed).length
      const base = `exposed=${exposed.length} readable=${exposed.length - readDenied.length} writable=${writable}`
      checks.push({
        id: 'scope',
        status: readDenied.length ? 'warn' : 'ok',
        detail: readDenied.length
          ? `${base}; read-denied by policy: ${readDenied.join(', ')}`
          : base,
      })
    }
  }

  let reachable = false
  if (!opts.skipNetwork && haUrl && token) {
    try {
      const rest = new HaRest({ haUrl, token, timeoutMs: 8000 })
      await rest.services() // any authed GET proves connectivity + token validity
      reachable = true
      checks.push({ id: 'ha-reachable', status: 'ok', detail: `${haUrl} responding` })
    } catch (err) {
      checks.push({ id: 'ha-reachable', status: 'fail', detail: (err as Error).message })
    }
  }

  // Admin-scope probe: does the token that catalog refresh will use (admin token
  // if set, else the standard token) actually carry admin? Exercises the real
  // WS registry path, so it turns the silent "refresh 401s forever" footgun into
  // a clear warn. Skipped when HA is unreachable (the failure would be network,
  // not privilege). A non-admin refresh token is a warn, not a fail: reads +
  // writes still work; only catalog refresh is broken.
  if (reachable && haUrl) {
    const refreshTokenEnv = adminToken ? adminTokenEnvName : tokenEnvName
    try {
      await fetchRegistrySnapshot({
        haUrl,
        token: adminToken ?? (token as string),
        timeoutMs: 8000,
      })
      checks.push({
        id: 'admin-scope',
        status: 'ok',
        detail: `catalog refresh authorized (via ${refreshTokenEnv})`,
      })
    } catch (err) {
      const code = (err as { code?: string }).code
      checks.push({
        id: 'admin-scope',
        status: 'warn',
        detail:
          code === 'HA_ADMIN_REQUIRED'
            ? `refresh token (${refreshTokenEnv}) is NOT admin — catalog refresh will fail. Set ${adminTokenEnvName} to an admin token`
            : `admin-scope probe inconclusive: ${(err as Error).message}`,
      })
    }
  }

  const ok = checks.every((c) => c.status !== 'fail')
  return { ok, checks }
}
