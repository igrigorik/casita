// Offline unit tests for the WS registry/exposure client. The auth handshake +
// result-collection state machine is the brittle part and had no coverage
// outside the gated live suite. We drive it with a fake socket (EventEmitter)
// injected via `wsFactory` — no real WebSocket, fully deterministic.

import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { fetchRegistrySnapshot } from './ha-ws.js'

const REGISTRY_RESULTS: Record<string, unknown> = {
  'config/area_registry/list': [{ area_id: 'garage', name: 'Garage', floor_id: 'main' }],
  'config/floor_registry/list': [{ floor_id: 'main', name: 'Main' }],
  'config/entity_registry/list': [
    { entity_id: 'light.kitchen', area_id: 'garage', device_id: null, platform: 'hue' },
  ],
  'config/device_registry/list': [{ id: 'dev1', area_id: 'garage' }],
  'homeassistant/expose_entity/list': {
    exposed_entities: {
      'light.kitchen': { conversation: true },
      'camera.hidden': { conversation: false },
      'sensor.no_flag': {},
    },
  },
}

interface FakeOpts {
  authResult?: 'auth_ok' | 'auth_invalid'
  /** command type → respond with success:false (simulates a registry call failing). */
  failType?: string
  /** error.code returned on a failed command (default 'nope'). 'unauthorized' ⇒ non-admin. */
  failCode?: string
  /** Don't emit auth_required at all → forces the timeout path. */
  silent?: boolean
  /** Emit a transport-level 'error' after attach instead of completing. */
  errorAfterAttach?: boolean
  /** Emit a non-JSON frame before auth_required (must be ignored, not fatal). */
  garbageFirst?: boolean
}

/**
 * A ws-like fake. Messages are emitted on microtasks so the production code has
 * attached its `.on(...)` handlers (inside the returned Promise's executor)
 * before any frame arrives.
 */
class FakeWs extends EventEmitter {
  sent: Array<Record<string, unknown>> = []
  closed = false
  constructor(private opts: FakeOpts) {
    super()
    queueMicrotask(() => {
      if (this.opts.garbageFirst) this.emit('message', '{not json')
      if (this.opts.errorAfterAttach) {
        this.emit('error', new Error('socket reset'))
        return
      }
      if (!this.opts.silent) this.emit('message', JSON.stringify({ type: 'auth_required' }))
    })
  }
  send(raw: string): void {
    const msg = JSON.parse(raw) as { id?: number; type: string; access_token?: string }
    this.sent.push(msg)
    queueMicrotask(() => {
      if (msg.type === 'auth') {
        this.emit('message', JSON.stringify({ type: this.opts.authResult ?? 'auth_ok' }))
        return
      }
      if (this.opts.failType && msg.type === this.opts.failType) {
        this.emit(
          'message',
          JSON.stringify({
            type: 'result',
            id: msg.id,
            success: false,
            error: { code: this.opts.failCode ?? 'nope' },
          }),
        )
        return
      }
      this.emit(
        'message',
        JSON.stringify({
          type: 'result',
          id: msg.id,
          success: true,
          result: REGISTRY_RESULTS[msg.type],
        }),
      )
    })
  }
  close(): void {
    this.closed = true
    this.emit('close')
  }
}

function run(opts: FakeOpts = {}, timeoutMs = 1000) {
  let socket: FakeWs | undefined
  const promise = fetchRegistrySnapshot({
    haUrl: 'http://ha:8123',
    token: 'tok',
    timeoutMs,
    wsFactory: () => {
      socket = new FakeWs(opts)
      return socket as unknown as import('ws').default
    },
  })
  return { promise, getSocket: () => socket }
}

describe('fetchRegistrySnapshot — happy path', () => {
  it('authenticates, fans out the 5 registry commands, and assembles the snapshot', async () => {
    const { promise, getSocket } = run()
    const snap = await promise
    // auth frame went first, then the 5 list commands.
    const sent = getSocket()?.sent ?? []
    expect(sent[0]).toMatchObject({ type: 'auth', access_token: 'tok' })
    expect(sent.slice(1).map((m) => m.type)).toEqual(
      expect.arrayContaining([
        'config/area_registry/list',
        'config/floor_registry/list',
        'config/entity_registry/list',
        'config/device_registry/list',
        'homeassistant/expose_entity/list',
      ]),
    )
    expect(snap.areas[0]?.name).toBe('Garage')
    expect(snap.floors[0]?.name).toBe('Main')
    expect(snap.entities[0]?.entity_id).toBe('light.kitchen')
    expect(snap.devices[0]?.id).toBe('dev1')
    expect(getSocket()?.closed).toBe(true) // cleanup closed the socket
  })

  it('maps exposure: only conversation===true is exposed (false/missing → false)', async () => {
    const snap = await run().promise
    expect(snap.exposed['light.kitchen']).toBe(true)
    expect(snap.exposed['camera.hidden']).toBe(false)
    expect(snap.exposed['sensor.no_flag']).toBe(false)
  })

  it('ignores a non-JSON frame instead of crashing', async () => {
    // garbage arrives before auth_required; the handshake must still complete.
    const snap = await run({ garbageFirst: true }).promise
    expect(snap.entities[0]?.entity_id).toBe('light.kitchen')
  })
})

describe('fetchRegistrySnapshot — failure modes', () => {
  it('rejects with TOKEN_MISSING on auth_invalid', async () => {
    await expect(run({ authResult: 'auth_invalid' }).promise).rejects.toMatchObject({
      code: 'TOKEN_MISSING',
    })
  })

  it('rejects with HA_ERROR when a registry command returns success:false', async () => {
    await expect(run({ failType: 'config/entity_registry/list' }).promise).rejects.toMatchObject({
      code: 'HA_ERROR',
    })
  })

  it('maps an `unauthorized` command failure to HA_ADMIN_REQUIRED (non-admin token)', async () => {
    // A non-admin token authenticates (auth_ok) but is rejected per-command on
    // the admin-gated registry/exposure reads. That must surface as a distinct,
    // actionable error — not a generic HA_ERROR blob.
    await expect(
      run({ failType: 'homeassistant/expose_entity/list', failCode: 'unauthorized' }).promise,
    ).rejects.toMatchObject({ code: 'HA_ADMIN_REQUIRED' })
  })

  it('rejects with HA_UNREACHABLE on a transport error', async () => {
    await expect(run({ errorAfterAttach: true }).promise).rejects.toMatchObject({
      code: 'HA_UNREACHABLE',
    })
  })

  it('rejects (timed out) when the server never speaks', async () => {
    await expect(run({ silent: true }, 20).promise).rejects.toMatchObject({
      code: 'HA_UNREACHABLE',
    })
  })
})
