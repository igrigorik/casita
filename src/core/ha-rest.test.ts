// Offline unit tests for the REST client. The transport is the brittle part
// (error mapping, 404→null, body truncation, header injection, timeout) and was
// previously only exercised by the gated live suite. We inject `fetchImpl` so
// these run deterministically with no network.

import { describe, expect, it } from 'vitest'
import type { CasitaError } from '../lib/errors.js'
import { HaRest } from './ha-rest.js'

/** Capture the URL + init of each call; reply with a caller-supplied Response. */
function stubFetch(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const impl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    return reply(url, init)
  }) as unknown as typeof fetch
  return { impl, calls }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('HaRest.req (transport + error mapping)', () => {
  it('sends a bearer token and strips the trailing slash from haUrl', async () => {
    const { impl, calls } = stubFetch(() => json([]))
    const rest = new HaRest({ haUrl: 'http://ha:8123/', token: 'sekret', fetchImpl: impl })
    await rest.states()
    expect(calls[0]?.url).toBe('http://ha:8123/api/states') // no double slash
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sekret')
    expect(headers['Content-Type']).toBe('application/json')
  })

  it('maps a thrown fetch (network failure) to HA_UNREACHABLE (retryable)', async () => {
    const { impl } = stubFetch(() => {
      throw new TypeError('fetch failed')
    })
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await expect(rest.states()).rejects.toMatchObject({
      code: 'HA_UNREACHABLE',
      retryable: true,
    })
    await expect(rest.states()).rejects.toThrow(/unreachable at http:\/\/ha/)
  })

  it('maps a 5xx to HA_ERROR (retryable) and truncates the body to 200 chars', async () => {
    const big = 'x'.repeat(500)
    const { impl } = stubFetch(() => new Response(big, { status: 503 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    let err: CasitaError | undefined
    try {
      await rest.states()
    } catch (e) {
      err = e as CasitaError
    }
    expect(err?.code).toBe('HA_ERROR')
    expect(err?.retryable).toBe(true)
    expect(err?.message).toContain('HTTP 503')
    expect(err?.message).toContain('x'.repeat(200))
    expect(err?.message).not.toContain('x'.repeat(201)) // capped
  })

  it('maps a 4xx to HA_ERROR (not retryable)', async () => {
    const { impl } = stubFetch(() => new Response('bad', { status: 400 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await expect(rest.states()).rejects.toMatchObject({ code: 'HA_ERROR', retryable: false })
  })

  it('never leaks the token into a thrown error message', async () => {
    const { impl } = stubFetch(() => new Response('upstream detail', { status: 500 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 'TOPSECRET', fetchImpl: impl })
    let err: CasitaError | undefined
    try {
      await rest.states()
    } catch (e) {
      err = e as CasitaError
    }
    expect(err?.message).not.toContain('TOPSECRET')
  })

  it('aborts after timeoutMs and surfaces HA_UNREACHABLE', async () => {
    // fetchImpl that only settles when the abort signal fires.
    const impl = ((_url: string, init: RequestInit = {}) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })) as unknown as typeof fetch
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', timeoutMs: 5, fetchImpl: impl })
    await expect(rest.states()).rejects.toMatchObject({ code: 'HA_UNREACHABLE' })
  })

  // Headers arrive, then the body: `first` at once, `rest` after `restAfterMs` (never, if
  // omitted). Like real fetch, the body read fails when the request is aborted.
  const slowBody = (status: number, first: string, rest?: string, restAfterMs = 0) =>
    ((_url: string, init: RequestInit = {}) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              const enc = new TextEncoder()
              c.enqueue(enc.encode(first))
              const t =
                rest === undefined
                  ? undefined
                  : setTimeout(() => {
                      c.enqueue(enc.encode(rest))
                      c.close()
                    }, restAfterMs)
              init.signal?.addEventListener('abort', () => {
                clearTimeout(t)
                c.error(new Error('aborted'))
              })
            },
          }),
          { status },
        ),
      )) as unknown as typeof fetch
  /** Settle within a second or report that it hung, so a regression fails fast. */
  const settled = <T>(p: Promise<T>) =>
    Promise.race([
      p.then(
        (v) => ({ ok: v }),
        (e) => ({ err: e as CasitaError }),
      ),
      new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 1000)),
    ])

  it('the timeout covers the body, not just the headers', async () => {
    // The clock used to stop when the headers arrived; a body that stalled after them
    // left the caller waiting with no limit.
    for (const status of [200, 503]) {
      const rest = new HaRest({
        haUrl: 'http://ha',
        token: 't',
        timeoutMs: 20,
        fetchImpl: slowBody(status, '['),
      })
      const res = await settled(rest.states())
      expect(res, `HTTP ${status}`).toMatchObject({
        err: { code: 'HA_UNREACHABLE', retryable: true },
      })
    }
  })

  it('a body that finishes inside the timeout is read in full', async () => {
    const rest = new HaRest({
      haUrl: 'http://ha',
      token: 't',
      timeoutMs: 500,
      fetchImpl: slowBody(200, '[', ']', 30),
    })
    expect(await settled(rest.logbookAll('2026-01-01T00:00:00Z'))).toEqual({ ok: [] })
  })

  it('says a timeout was a timeout, and does not call Home Assistant unreachable', async () => {
    // Found on a real Home Assistant: a script that outlasted the wait was reported as
    // "Home Assistant unreachable" while Home Assistant was up and running it. Running out
    // of time says nothing about whether the server can be reached.
    const rest = new HaRest({
      haUrl: 'http://ha',
      token: 't',
      timeoutMs: 20,
      fetchImpl: slowBody(200, '['),
    })
    const res = (await settled(rest.states())) as { err: CasitaError }
    expect(res.err.message).toBe(
      'Home Assistant at http://ha gave no complete response within 20 ms',
    )
    expect(res.err.message).not.toMatch(/unreachable/i)
  })

  it('treats an empty 200 body as null (no JSON parse error)', async () => {
    const { impl } = stubFetch(() => new Response('', { status: 200 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    // logbookAll passes the null through as []
    await expect(rest.logbookAll('2026-01-01T00:00:00Z')).resolves.toEqual([])
  })
})

describe('HaRest.states', () => {
  it('maps /api/states into a LiveState map with defaults for missing fields', async () => {
    const { impl } = stubFetch(() =>
      json([
        {
          entity_id: 'light.kitchen',
          state: 'on',
          last_changed: 't1',
          last_updated: 't2',
          last_reported: 't3',
          attributes: { brightness: 5 },
        },
        { entity_id: 'sensor.bare', state: '42' }, // no last_changed/attributes
      ]),
    )
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    const map = await rest.states()
    expect(map.get('light.kitchen')).toEqual({
      state: 'on',
      last_changed: 't1',
      last_updated: 't2',
      last_reported: 't3',
      attributes: { brightness: 5 },
    })
    expect(map.get('sensor.bare')).toEqual({
      state: '42',
      last_changed: null,
      last_updated: null,
      last_reported: null,
      attributes: {},
    })
  })
})

describe('HaRest.state (single entity)', () => {
  it('returns the LiveState for a known entity', async () => {
    const { impl, calls } = stubFetch(() =>
      json({ entity_id: 'sensor.x', state: '7', attributes: { unit_of_measurement: '%' } }),
    )
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    const s = await rest.state('sensor.x')
    expect(s?.state).toBe('7')
    expect(s?.attributes).toEqual({ unit_of_measurement: '%' })
    expect(calls[0]?.url).toBe('http://ha/api/states/sensor.x')
  })

  it('returns null on 404 (unknown entity) instead of throwing', async () => {
    const { impl } = stubFetch(() => new Response('Entity not found', { status: 404 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await expect(rest.state('sensor.nope')).resolves.toBeNull()
  })

  it('rethrows a non-404 error', async () => {
    const { impl } = stubFetch(() => new Response('boom', { status: 500 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await expect(rest.state('sensor.x')).rejects.toMatchObject({ code: 'HA_ERROR' })
  })

  it('url-encodes the entity id', async () => {
    const { impl, calls } = stubFetch(() => json({ entity_id: 'x', state: 'on' }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await rest.state('light.weird name/slash')
    expect(calls[0]?.url).toBe('http://ha/api/states/light.weird%20name%2Fslash')
  })
})

describe('HaRest.history / logbook', () => {
  it('history unwraps the HA [[...]] envelope to the first series (or [])', async () => {
    const { impl, calls } = stubFetch(() =>
      json([
        [
          { entity_id: 'sensor.x', state: '1' },
          { entity_id: 'sensor.x', state: '2' },
        ],
      ]),
    )
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    const h = await rest.history('sensor.x', '2026-01-01T00:00:00Z')
    expect(h.map((r) => r.state)).toEqual(['1', '2'])
    expect(calls[0]?.url).toContain('/api/history/period/')
    expect(calls[0]?.url).toContain('filter_entity_id=sensor.x')
    expect(calls[0]?.url).toContain('minimal_response')
  })

  it('history returns [] when HA replies null', async () => {
    const { impl } = stubFetch(() => new Response('null', { status: 200 }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await expect(rest.history('sensor.x', 's')).resolves.toEqual([])
  })

  it('logbook (per-entity) passes the entity filter', async () => {
    const { impl, calls } = stubFetch(() => json([{ message: 'changed' }]))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    const lb = await rest.logbook('sensor.x', '2026-01-01T00:00:00Z')
    expect(lb).toHaveLength(1)
    expect(calls[0]?.url).toContain('entity=sensor.x')
  })
})

describe('HaRest.callService', () => {
  it('POSTs to /api/services/<domain>/<service> with a JSON body', async () => {
    const { impl, calls } = stubFetch(() => json({ ok: true }))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    const res = await rest.callService('script', 'casita_goodnight', { dim: 30 })
    expect(res).toEqual({ ok: true })
    expect(calls[0]?.url).toBe('http://ha/api/services/script/casita_goodnight')
    expect(calls[0]?.init.method).toBe('POST')
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ dim: 30 })
  })

  it('waits as long as the caller says, not the client default', async () => {
    // A script call returns when the script finishes. The answer here arrives after the
    // client's own 5 ms timeout and inside the 500 ms the caller allows.
    const impl = ((_url: string, init: RequestInit = {}) =>
      new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => resolve(json([])), 40)
        init.signal?.addEventListener('abort', () => {
          clearTimeout(t)
          reject(new Error('aborted'))
        })
      })) as unknown as typeof fetch
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', timeoutMs: 5, fetchImpl: impl })
    await expect(rest.callService('script', 'slow', {}, { timeoutMs: 500 })).resolves.toEqual([])
    await expect(rest.callService('script', 'slow', {})).rejects.toMatchObject({
      code: 'HA_UNREACHABLE',
    })
  })

  it('url-encodes the service name', async () => {
    const { impl, calls } = stubFetch(() => json([]))
    const rest = new HaRest({ haUrl: 'http://ha', token: 't', fetchImpl: impl })
    await rest.callService('script', '../states/x?y', {})
    expect(calls[0]?.url).toBe('http://ha/api/services/script/..%2Fstates%2Fx%3Fy')
  })
})
