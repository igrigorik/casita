// Home Assistant WebSocket client — registries + exposure only.
//
// These have no REST equivalent (config/*_registry/list, expose_entity/list),
// so `ws` is the one unavoidable transport dependency. Connection is one-shot
// per refresh: connect → auth → batch the commands we need → close.

import WebSocket from 'ws'
import { CasitaError, describeNetError, ErrorCodes } from '../lib/errors.js'

export interface AreaRecord {
  area_id: string
  name: string
  floor_id: string | null
  aliases?: string[]
}
export interface FloorRecord {
  floor_id: string
  name: string
}
export interface EntityRecord {
  entity_id: string
  /** The integration's stable id for the entity; unchanged when entity_id is renamed.
   *  For a script it is the key in the scripts config, and the name of its service. */
  unique_id?: string | null
  area_id: string | null
  device_id: string | null
  platform: string | null
  entity_category: string | null
  name: string | null
  original_name?: string | null
  aliases?: string[]
  hidden_by: string | null
  disabled_by: string | null
}
export interface DeviceRecord {
  id: string
  area_id: string | null
}

export interface HaRegistrySnapshot {
  areas: AreaRecord[]
  floors: FloorRecord[]
  entities: EntityRecord[]
  devices: DeviceRecord[]
  /** entity_id -> exposed-for-conversation. */
  exposed: Record<string, boolean>
}

export interface HaWsOptions {
  haUrl: string
  token: string
  timeoutMs?: number
  /** Test injection: a factory returning a ws-like socket. */
  wsFactory?: (url: string) => WebSocket
}

function toWsUrl(haUrl: string): string {
  const u = haUrl.replace(/\/+$/, '')
  return `${u.replace(/^http/, 'ws')}/api/websocket`
}

/**
 * Open one authenticated WS session and fetch all registry + exposure data.
 * Resolves a single snapshot; rejects (CasitaError) on auth/transport failure.
 */
export function fetchRegistrySnapshot(opts: HaWsOptions): Promise<HaRegistrySnapshot> {
  const url = toWsUrl(opts.haUrl)
  const timeoutMs = opts.timeoutMs ?? 15_000
  const ws = opts.wsFactory ? opts.wsFactory(url) : new WebSocket(url)

  // Command id -> { kind, resolve }. HA echoes our id on each result frame.
  const pending = new Map<number, { kind: keyof Collected }>()
  const collected: Collected = {
    areas: undefined,
    floors: undefined,
    entities: undefined,
    devices: undefined,
    exposed: undefined,
  }
  let nextId = 1

  return new Promise<HaRegistrySnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(
        new CasitaError(ErrorCodes.HA_UNREACHABLE, 'WS registry fetch timed out', {
          retryable: true,
        }),
      )
    }, timeoutMs)

    function cleanup() {
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // best-effort
      }
    }

    function send(kind: keyof Collected, type: string) {
      const id = nextId++
      pending.set(id, { kind })
      ws.send(JSON.stringify({ id, type }))
    }

    function maybeDone() {
      if (
        collected.areas &&
        collected.floors &&
        collected.entities &&
        collected.devices &&
        collected.exposed
      ) {
        cleanup()
        resolve({
          areas: collected.areas,
          floors: collected.floors,
          entities: collected.entities,
          devices: collected.devices,
          exposed: collected.exposed,
        })
      }
    }

    ws.on('message', (raw: WebSocket.RawData) => {
      let msg: WsMessage
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: opts.token }))
        return
      }
      if (msg.type === 'auth_invalid') {
        cleanup()
        reject(new CasitaError(ErrorCodes.TOKEN_MISSING, 'HA rejected the token (auth_invalid)'))
        return
      }
      if (msg.type === 'auth_ok') {
        send('areas', 'config/area_registry/list')
        send('floors', 'config/floor_registry/list')
        send('entities', 'config/entity_registry/list')
        send('devices', 'config/device_registry/list')
        send('exposed', 'homeassistant/expose_entity/list')
        return
      }
      if (msg.type === 'result' && typeof msg.id === 'number') {
        const p = pending.get(msg.id)
        if (!p) return
        pending.delete(msg.id)
        if (!msg.success) {
          cleanup()
          // The registry/exposure WS commands are admin-gated. A non-admin
          // token authenticates (auth_ok) but is rejected per-command with
          // `unauthorized`. Surface that as a distinct, actionable error rather
          // than a raw HA_ERROR blob (the operator needs to know it's a token
          // privilege problem, not a transient failure).
          const errCode = (msg.error as { code?: string } | undefined)?.code
          if (errCode === 'unauthorized') {
            reject(
              new CasitaError(
                ErrorCodes.HA_ADMIN_REQUIRED,
                `Catalog refresh needs an admin token: Home Assistant rejected the admin command "${p.kind}" (unauthorized). The token in use is not an admin user. Point an admin token at admin_token_env (default CASITA_HA_ADMIN_TOKEN) — reads and writes stay on the standard, non-admin token.`,
              ),
            )
            return
          }
          reject(
            new CasitaError(
              ErrorCodes.HA_ERROR,
              `WS ${p.kind} failed: ${JSON.stringify(msg.error ?? {})}`,
            ),
          )
          return
        }
        ingest(collected, p.kind, msg.result)
        maybeDone()
      }
    })

    ws.on('error', (err: Error) => {
      cleanup()
      reject(
        new CasitaError(ErrorCodes.HA_UNREACHABLE, `WS ${url}: ${describeNetError(err)}`, {
          retryable: true,
        }),
      )
    })
    ws.on('close', () => clearTimeout(timer))
  })
}

interface Collected {
  areas: AreaRecord[] | undefined
  floors: FloorRecord[] | undefined
  entities: EntityRecord[] | undefined
  devices: DeviceRecord[] | undefined
  exposed: Record<string, boolean> | undefined
}

// --- recorder long-term statistics (numeric anomaly + trend substrate) --------
// recorder/statistics_during_period is a NON-admin read, so it rides the standard
// token (unlike the registry commands above). One connection fetches the metadata
// (has_sum/unit, to pick sum-vs-mean math) plus one series per requested window
// (anomaly needs 1; trend needs 2: recent + prior).

export interface StatisticsRow {
  start: number
  end: number
  min: number | null
  max: number | null
  mean: number | null
  sum: number | null
}
export interface StatisticsMeta {
  has_sum: boolean
  unit: string | null
}
export interface StatisticsWindow {
  start: string // ISO
  end: string // ISO
}
export interface StatisticsResult {
  meta: Map<string, StatisticsMeta>
  /** windows[i] corresponds to opts.windows[i]: statistic_id -> rows. */
  windows: Array<Map<string, StatisticsRow[]>>
}
export interface FetchStatisticsOptions {
  haUrl: string
  token: string
  statisticIds: string[]
  windows: StatisticsWindow[]
  period: 'hour' | '5minute' | 'day'
  timeoutMs?: number
  wsFactory?: (url: string) => WebSocket
}

export function fetchStatistics(opts: FetchStatisticsOptions): Promise<StatisticsResult> {
  const url = toWsUrl(opts.haUrl)
  const timeoutMs = opts.timeoutMs ?? 15_000
  const ws = opts.wsFactory ? opts.wsFactory(url) : new WebSocket(url)
  const want = new Set(opts.statisticIds)

  // id -> window index, or -1 for the metadata (list_statistic_ids) frame.
  const pending = new Map<number, number>()
  const meta = new Map<string, StatisticsMeta>()
  const windows: Array<Map<string, StatisticsRow[]> | undefined> = opts.windows.map(() => undefined)
  let nextId = 1

  return new Promise<StatisticsResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(
        new CasitaError(ErrorCodes.HA_UNREACHABLE, 'WS statistics fetch timed out', {
          retryable: true,
        }),
      )
    }, timeoutMs)
    function cleanup() {
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // best-effort
      }
    }
    // Every in-flight frame (1 metadata + one per window) lives in `pending`
    // and is deleted on receipt, so an empty map = all results in. This gates
    // on the metadata frame too -- resolving before it arrives would drop
    // has_sum and silently misclassify energy (sum) series as mean-level.
    function maybeDone() {
      if (pending.size === 0) {
        cleanup()
        resolve({ meta, windows: windows as Array<Map<string, StatisticsRow[]>> })
      }
    }

    ws.on('message', (raw: WebSocket.RawData) => {
      let msg: WsMessage
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: opts.token }))
        return
      }
      if (msg.type === 'auth_invalid') {
        cleanup()
        reject(new CasitaError(ErrorCodes.TOKEN_MISSING, 'HA rejected the token (auth_invalid)'))
        return
      }
      if (msg.type === 'auth_ok') {
        const metaId = nextId++
        pending.set(metaId, -1)
        ws.send(JSON.stringify({ id: metaId, type: 'recorder/list_statistic_ids' }))
        opts.windows.forEach((w, i) => {
          const id = nextId++
          pending.set(id, i)
          ws.send(
            JSON.stringify({
              id,
              type: 'recorder/statistics_during_period',
              start_time: w.start,
              end_time: w.end,
              statistic_ids: opts.statisticIds,
              period: opts.period,
            }),
          )
        })
        return
      }
      if (msg.type === 'result' && typeof msg.id === 'number') {
        const idx = pending.get(msg.id)
        if (idx === undefined) return
        pending.delete(msg.id)
        if (!msg.success) {
          cleanup()
          reject(
            new CasitaError(
              ErrorCodes.HA_ERROR,
              `WS statistics failed: ${JSON.stringify(msg.error ?? {})}`,
            ),
          )
          return
        }
        if (idx === -1) {
          for (const r of (msg.result ?? []) as Array<Record<string, unknown>>) {
            const id = r.statistic_id as string
            if (!want.has(id)) continue
            meta.set(id, {
              has_sum: r.has_sum === true,
              unit:
                (r.statistics_unit_of_measurement as string) ??
                (r.unit_of_measurement as string) ??
                null,
            })
          }
        } else {
          windows[idx] = new Map(
            Object.entries((msg.result ?? {}) as Record<string, StatisticsRow[]>),
          )
        }
        maybeDone()
      }
    })
    ws.on('error', (err: Error) => {
      cleanup()
      reject(
        new CasitaError(ErrorCodes.HA_UNREACHABLE, `WS ${url}: ${describeNetError(err)}`, {
          retryable: true,
        }),
      )
    })
    ws.on('close', () => clearTimeout(timer))
  })
}

interface WsMessage {
  id?: number
  type: string
  success?: boolean
  error?: unknown
  result?: unknown
}

function ingest(c: Collected, kind: keyof Collected, result: unknown): void {
  if (kind === 'exposed') {
    // result: { exposed_entities: { <entity_id>: { conversation: true } } }
    const ee = (result as { exposed_entities?: Record<string, { conversation?: boolean }> })
      ?.exposed_entities
    const map: Record<string, boolean> = {}
    for (const [eid, v] of Object.entries(ee ?? {})) map[eid] = v?.conversation === true
    c.exposed = map
    return
  }
  c[kind] = (result ?? []) as never
}
