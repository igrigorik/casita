// Home Assistant REST client. Native fetch; bearer token never logged.
//
// REST covers the live/volatile + service surfaces: states, service calls,
// history, logbook. Slow-moving structure (registries, exposure) is WS-only and
// lives in ha-ws.ts.

import { CasitaError, describeNetError, ErrorCodes } from '../lib/errors.js'
import type { LiveState } from '../lib/types.js'

export interface HaRestOptions {
  haUrl: string
  token: string
  /** Per-request timeout in ms. */
  timeoutMs?: number
  /** Test injection. Defaults to global fetch. */
  fetchImpl?: typeof fetch
}

interface RawState {
  entity_id: string
  state: string
  last_changed?: string
  last_updated?: string
  last_reported?: string
  attributes?: Record<string, unknown>
}

export class HaRest {
  private haUrl: string
  private token: string
  private timeoutMs: number
  private fetchImpl: typeof fetch

  constructor(opts: HaRestOptions) {
    this.haUrl = opts.haUrl.replace(/\/+$/, '')
    this.token = opts.token
    this.timeoutMs = opts.timeoutMs ?? 12_000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private async req(
    path: string,
    init: RequestInit = {},
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    let res: Response
    let text: string
    try {
      res = await this.fetchImpl(`${this.haUrl}${path}`, {
        ...init,
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      })
      // The clock stays armed while the body is read. Headers can arrive long before
      // the last byte, and a timeout that stopped at the headers left a stalled body
      // waiting with no limit at all.
      text = await res.text()
    } catch (err) {
      // Running out of time is worded apart from failing to connect. The wait can end
      // while Home Assistant is up and busy with the request (a script that takes longer
      // than the caller waits), and "unreachable" there sends the reader looking for a
      // network fault that does not exist. The code stays HA_UNREACHABLE for both: callers
      // match on it, and either way no answer arrived.
      const message = ctrl.signal.aborted
        ? `Home Assistant at ${this.haUrl} gave no complete response within ${timeoutMs} ms`
        : `Home Assistant unreachable at ${this.haUrl}: ${describeNetError(err)}`
      throw new CasitaError(ErrorCodes.HA_UNREACHABLE, message, { retryable: true })
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) {
      throw new CasitaError(
        ErrorCodes.HA_ERROR,
        `HA ${path} returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
        { retryable: res.status >= 500 },
      )
    }
    return text ? JSON.parse(text) : null
  }

  /** All entity states. One cheap call; the live half of every read. */
  async states(): Promise<Map<string, LiveState>> {
    const raw = (await this.req('/api/states')) as RawState[]
    const map = new Map<string, LiveState>()
    for (const s of raw) {
      map.set(s.entity_id, {
        state: s.state,
        last_changed: s.last_changed ?? null,
        last_updated: s.last_updated ?? null,
        last_reported: s.last_reported ?? null,
        attributes: s.attributes ?? {},
      })
    }
    return map
  }

  async state(entityId: string): Promise<LiveState | null> {
    try {
      const s = (await this.req(`/api/states/${encodeURIComponent(entityId)}`)) as RawState
      return {
        state: s.state,
        last_changed: s.last_changed ?? null,
        last_updated: s.last_updated ?? null,
        last_reported: s.last_reported ?? null,
        attributes: s.attributes ?? {},
      }
    } catch (err) {
      if (err instanceof CasitaError && err.message.includes('HTTP 404')) return null
      throw err
    }
  }

  /** State history for one entity since an ISO timestamp. */
  async history(entityId: string, sinceIso: string): Promise<RawState[]> {
    const path = `/api/history/period/${encodeURIComponent(sinceIso)}?filter_entity_id=${encodeURIComponent(entityId)}&minimal_response`
    const raw = (await this.req(path)) as RawState[][] | null
    return raw?.[0] ?? []
  }

  /** Logbook entries for one entity since an ISO timestamp. */
  async logbook(entityId: string, sinceIso: string): Promise<unknown[]> {
    const path = `/api/logbook/${encodeURIComponent(sinceIso)}?entity=${encodeURIComponent(entityId)}`
    const raw = (await this.req(path)) as unknown[] | null
    return raw ?? []
  }

  /** House-wide logbook since an ISO timestamp (no entity filter). */
  async logbookAll(sinceIso: string): Promise<unknown[]> {
    const raw = (await this.req(`/api/logbook/${encodeURIComponent(sinceIso)}`)) as unknown[] | null
    return raw ?? []
  }

  /**
   * Call a service. Used only by the (allowlisted) action path. Home Assistant answers
   * when the action has finished, with the states it changed, so the caller sets how long
   * to wait. Giving up does not stop the action: the server keeps running it.
   */
  async callService(
    domain: string,
    service: string,
    data: Record<string, unknown>,
    opts: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    return this.req(
      `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
      { method: 'POST', body: JSON.stringify(data) },
      opts.timeoutMs,
    )
  }

  /** Service catalog (domains + services + field schemas). */
  async services(): Promise<Array<{ domain: string; services: Record<string, unknown> }>> {
    return (await this.req('/api/services')) as Array<{
      domain: string
      services: Record<string, unknown>
    }>
  }
}
