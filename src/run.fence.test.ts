// Write-path fence test.
//
// `casita run` is the only command that can change the house, and its caller may be the
// agent it constrains. This drives it through the real CLI (argv parsing, config, policy,
// fetch and ws transports) against a fake Home Assistant that behaves the way the real one
// does where it matters here (from homeassistant/components/script and .../api):
//   - a script's service is registered under its UNIQUE id, which stays put when the
//     entity id is renamed
//   - every key of the call's data becomes a script variable
//   - the call waits for the script, and is not cancelled when the client goes away
//   - the response is the full state of every entity the script changed
//
// What it pins:
//   1. nothing is sent unless writes are enabled, the target is an allowed, exposed script
//      as Home Assistant describes it NOW, and every input key is a field it declares
//   2. the script that runs is the script that was checked, even after a rename
//   3. a fire is on record before it is sent; a refusal is on record too
//   4. an unanswered or failed call is reported as outcome-unknown and never as retryable
//   5. a fire returns nothing about entities the caller may not read

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { createCasitaCli } from './cli.js'

const DATA_TOKEN = 'run-fence-data-token'
const ADMIN_TOKEN = 'run-fence-admin-token'
// How long casita waits for a script before reporting the outcome as unknown. Short here
// so the slow-script case takes milliseconds; SLOW_MS is how long the fake then takes.
const RUN_TIMEOUT_MS = 250
const SLOW_MS = 900

interface FakeScript {
  entityId: string
  /** The service name Home Assistant registers for it: its key in the scripts config. */
  uniqueId: string
  exposed: boolean
  fields?: string[]
  /** Fields the script marks `required: true`. */
  required?: string[]
}

const DEFAULT_SCRIPTS: FakeScript[] = [
  {
    entityId: 'script.casita_porch_on',
    uniqueId: 'casita_porch_on',
    exposed: true,
    fields: ['level'],
  },
  {
    entityId: 'script.casita_set_level',
    uniqueId: 'casita_set_level',
    exposed: true,
    fields: ['level'],
    required: ['level'],
  },
  { entityId: 'script.casita_open_garage', uniqueId: 'casita_open_garage', exposed: true },
  { entityId: 'script.casita_hidden', uniqueId: 'casita_hidden', exposed: false },
  { entityId: 'script.other', uniqueId: 'other', exposed: true },
]

interface Post {
  service: string
  body: Record<string, unknown>
  token: string
  /** The entity whose script this service call actually runs. */
  ranEntity: string | null
  /** What the audit log held at the moment the call arrived. */
  auditAtArrival: string
}

const world = {
  /** Every HTTP request and WebSocket session the fake has seen. */
  contacts: 0,
  scripts: DEFAULT_SCRIPTS,
  postMode: 'ok' as 'ok' | 'slow' | 'stalled' | 'error500',
  posts: [] as Post[],
}

let home = ''
const auditText = () => {
  const dir = join(home, 'audit')
  if (!existsSync(dir)) return ''
  return readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), 'utf-8'))
    .join('')
}
const auditRecords = () =>
  auditText()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)

function startFakeHa(): Promise<Server> {
  const now = () => new Date().toISOString()
  const state = (entity_id: string, value: string, attributes: Record<string, unknown> = {}) => ({
    entity_id,
    state: value,
    attributes,
    last_changed: now(),
    last_updated: now(),
    last_reported: now(),
  })
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
    })
    req.on('end', () => {
      world.contacts++
      const path = new URL(req.url ?? '/', 'http://fake').pathname
      const json = (body: unknown, code = 200) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.method === 'POST' && path.startsWith('/api/services/script/')) {
        const service = path.slice('/api/services/script/'.length)
        world.posts.push({
          service,
          body: JSON.parse(raw || '{}'),
          token: (req.headers.authorization ?? '').replace(/^Bearer /, ''),
          ranEntity: world.scripts.find((s) => s.uniqueId === service)?.entityId ?? null,
          auditAtArrival: auditText(),
        })
        if (world.postMode === 'error500') return json({ message: 'script failed half way' }, 500)
        // What the script changed: one entity the caller can read, one it cannot. Home
        // Assistant's answer also carries the script's own entity, as a real one does.
        const ran = world.scripts.find((s) => s.uniqueId === service)?.entityId
        const changed = [
          ...(ran ? [state(ran, 'off', { last_triggered: now() })] : []),
          state('light.porch', 'on', { brightness: 255 }),
          state('lock.front_door', 'LIVE_CANARY_UNLOCKED', { code: 'LIVE_CANARY_ATTR' }),
        ]
        if (world.postMode === 'slow') return void setTimeout(() => json(changed), SLOW_MS)
        if (world.postMode === 'stalled') {
          // The script ran; the answer starts and never finishes.
          res.writeHead(200, { 'content-type': 'application/json' })
          return void res.write('[')
        }
        return json(changed)
      }
      if (req.method !== 'GET') return json({ message: 'unexpected' }, 405)
      if (path === '/api/states') {
        return json([
          state('light.porch', 'off', { friendly_name: 'Porch' }),
          state('lock.front_door', 'locked', { friendly_name: 'Front Door' }),
          ...world.scripts.map((s) => state(s.entityId, 'off')),
        ])
      }
      if (path === '/api/services') {
        return json([
          {
            domain: 'script',
            services: Object.fromEntries(
              world.scripts.map((s) => [
                s.uniqueId,
                {
                  name: s.uniqueId,
                  description: '',
                  fields: Object.fromEntries(
                    (s.fields ?? []).map((f) => [
                      f,
                      s.required?.includes(f) ? { required: true } : {},
                    ]),
                  ),
                },
              ]),
            ),
          },
        ])
      }
      if (path.startsWith('/api/states/'))
        return json(state(decodeURIComponent(path.slice(12)), 'off'))
      return json({ message: 'not found' }, 404)
    })
  })
  const wss = new WebSocketServer({ server, path: '/api/websocket' })
  wss.on('connection', (ws) => {
    world.contacts++
    ws.send(JSON.stringify({ type: 'auth_required' }))
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; type: string }
      if (msg.type === 'auth') return ws.send(JSON.stringify({ type: 'auth_ok' }))
      const registry = (entity_id: string, unique_id: string) => ({
        entity_id,
        unique_id,
        area_id: null,
        device_id: null,
        platform: entity_id.split('.')[0],
        entity_category: null,
        name: null,
        aliases: [],
        hidden_by: null,
        disabled_by: null,
      })
      const results: Record<string, unknown> = {
        'config/area_registry/list': [],
        'config/floor_registry/list': [],
        'config/device_registry/list': [],
        'config/entity_registry/list': [
          registry('light.porch', 'porch-1'),
          registry('lock.front_door', 'lock-1'),
          ...world.scripts.map((s) => registry(s.entityId, s.uniqueId)),
        ],
        'homeassistant/expose_entity/list': {
          exposed_entities: {
            'light.porch': { conversation: true },
            'lock.front_door': { conversation: false },
            ...Object.fromEntries(
              world.scripts.map((s) => [s.entityId, { conversation: s.exposed }]),
            ),
          },
        },
      }
      ws.send(
        JSON.stringify({ id: msg.id, type: 'result', success: true, result: results[msg.type] }),
      )
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

describe('the write fence: casita run', () => {
  const saved: Record<string, string | undefined> = {}
  let server: Server
  let port = 0

  /** Run the real CLI; returns the parsed JSON it printed. */
  async function casita(...argv: string[]): Promise<Record<string, unknown>> {
    let out = ''
    await createCasitaCli({ runTimeoutMs: RUN_TIMEOUT_MS }).serve(argv, {
      stdout: (s: string) => {
        out += s
      },
      exit: () => {},
      env: process.env as Record<string, string>,
    })
    return { ...(JSON.parse(out) as Record<string, unknown>), raw: out }
  }
  const writesOn = () =>
    writeFileSync(
      join(home, 'config.yaml'),
      `ha_url: http://127.0.0.1:${port}\npolicy:\n  write:\n    allow_prefixes: ["script.casita_"]\n    deny_entities: ["*garage*"]\n`,
    )

  beforeAll(async () => {
    server = await startFakeHa()
    port = (server.address() as AddressInfo).port
    for (const k of ['CASITA_HOME', 'CASITA_HA_URL', 'CASITA_HA_TOKEN', 'CASITA_HA_ADMIN_TOKEN']) {
      saved[k] = process.env[k]
    }
    delete process.env.CASITA_HA_URL
    process.env.CASITA_HA_TOKEN = DATA_TOKEN
    process.env.CASITA_HA_ADMIN_TOKEN = ADMIN_TOKEN
  })
  beforeEach(() => {
    if (home) rmSync(home, { recursive: true, force: true })
    home = mkdtempSync(join(tmpdir(), 'casita-run-fence-'))
    process.env.CASITA_HOME = home
    world.scripts = DEFAULT_SCRIPTS
    world.postMode = 'ok'
    world.posts = []
    world.contacts = 0
    writesOn()
  })
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    server?.closeAllConnections()
    server?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  it('fires an allowed, exposed script and says what it changed, readable entities only', async () => {
    const res = await casita('run', 'casita_porch_on', '--set', '/level=30', '--execute')
    expect(world.posts).toHaveLength(1)
    expect(world.posts[0]).toMatchObject({
      service: 'casita_porch_on',
      body: { level: 30 },
      token: DATA_TOKEN, // the data-plane token; the admin token never carries a write
    })
    expect(res.result).toEqual({
      dry_run: false,
      fired: true,
      outcome: 'completed',
      changed: [{ entity_id: 'light.porch', state: 'on' }],
    })
    // Home Assistant's answer included the full state of a lock the caller may not read.
    expect(String(res.raw)).not.toContain('LIVE_CANARY')
    expect(auditText()).not.toContain('LIVE_CANARY')
  })

  it('puts the fire on record before it is sent', async () => {
    const res = await casita('run', 'casita_porch_on', '--execute')
    const before = world.posts[0]?.auditAtArrival ?? ''
    const intent = before
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(intent).toHaveLength(1)
    expect(intent[0]).toMatchObject({
      event: 'dispatching',
      audit_id: res.audit_id,
      script: 'script.casita_porch_on',
      service: 'script.casita_porch_on',
    })
    expect(auditRecords().map((r) => r.event)).toEqual(['dispatching', 'completed'])
  })

  it('a preview sends nothing', async () => {
    const res = await casita('run', 'casita_porch_on', '--set', '/level=30')
    expect(res.result).toEqual({ dry_run: true, fired: false })
    expect(res.preview).toEqual({ service: 'script.casita_porch_on', data: { level: 30 } })
    expect(world.posts).toEqual([])
    expect(auditRecords().map((r) => r.event)).toEqual(['preview'])
  })

  const refusals: [string, string[], string][] = [
    ['a non-script entity', ['run', 'light.porch', '--execute'], 'WRITE_NOT_ALLOWED'],
    [
      'a script outside the allow prefix',
      ['run', 'script.other', '--execute'],
      'WRITE_NOT_ALLOWED',
    ],
    ['a script matching a deny rule', ['run', 'casita_open_garage', '--execute'], 'WRITE_DENIED'],
    ['a script that does not exist', ['run', 'casita_nope', '--execute'], 'SCRIPT_UNKNOWN'],
    ['a script that is not exposed', ['run', 'casita_hidden', '--execute'], 'NOT_EXPOSED'],
    [
      'a variable the script does not declare',
      ['run', 'casita_porch_on', '--set', '/entity_id=lock.front_door', '--execute'],
      'INVALID_INPUT',
    ],
    ['a required field left out', ['run', 'casita_set_level', '--execute'], 'INVALID_INPUT'],
    [
      'a nested --set path',
      ['run', 'casita_porch_on', '--set', '/__proto__/polluted=1', '--execute'],
      'INVALID_INPUT',
    ],
    [
      'input that is not a JSON object',
      ['run', 'casita_porch_on', '--input', '[1]', '--execute'],
      'INVALID_INPUT',
    ],
    [
      'an --input given as an empty string',
      ['run', 'casita_porch_on', '--input', '', '--execute'],
      'INVALID_INPUT',
    ],
    [
      'input over the size limit',
      ['run', 'casita_porch_on', '--set', `/level=${'9'.repeat(20_000)}`, '--execute'],
      'INVALID_INPUT',
    ],
  ]
  for (const [what, argv, code] of refusals) {
    it(`refuses ${what}: nothing is sent, and the attempt is on record`, async () => {
      const res = await casita(...argv)
      expect(res.code).toBe(code)
      expect(world.posts).toEqual([])
      const records = auditRecords()
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ event: 'refused', code })
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })
  }

  // The CLI parser drops positional arguments it has no slot for. `--execute` is a bare
  // flag, so in `run x --execute false` the "false" was dropped and the script fired: the
  // opposite of what was typed.
  for (const argv of [
    ['run', 'casita_porch_on', '--execute', 'false'],
    ['run', 'casita_porch_on', '--execute', '0'],
    ['run', 'casita_porch_on', 'casita_open_garage', '--execute'],
    ['run', 'casita_porch_on', '--execute', 'false', 'really'],
  ]) {
    it(`refuses a stray argument and sends nothing: casita ${argv.join(' ')}`, async () => {
      const res = await casita(...argv)
      expect(res.code).toBe('INVALID_INPUT')
      expect(String(res.message)).toMatch(/--execute takes no value/)
      expect(world.posts).toEqual([])
      expect(auditRecords()).toMatchObject([{ event: 'refused', code: 'INVALID_INPUT' }])
    })
  }

  it('the ways of declining to execute all preview', async () => {
    for (const argv of [
      ['run', 'casita_porch_on'],
      ['run', 'casita_porch_on', '--execute=false'],
      ['run', 'casita_porch_on', '--no-execute'],
    ]) {
      const res = await casita(...argv)
      expect(res.result, argv.join(' ')).toEqual({ dry_run: true, fired: false })
    }
    expect(world.posts).toEqual([])
  })

  // --view reshapes the output. It is applied after the command has run, so on `run` a
  // view that fails used to turn a script that HAD run into an error the caller would
  // read as "it failed" and send again.
  for (const view of ['[', ':no-such-view']) {
    it(`a --view that cannot work stops the run before anything is sent: --view '${view}'`, async () => {
      const res = await casita('run', 'casita_porch_on', '--execute', '--view', view)
      expect(res.code).toBe('VIEW_ERROR')
      expect(world.posts).toEqual([])
      expect(world.contacts).toBe(0) // not even the checks ran
    })
  }

  it('a --view that fails on the result does not hide that the script ran', async () => {
    // Parses fine; fails only against the data (length() of a boolean).
    const res = await casita(
      'run',
      'casita_porch_on',
      '--execute',
      '--view',
      'length(result.fired)',
    )
    expect(world.posts).toHaveLength(1)
    expect(res.code).toBeUndefined()
    expect(res.result).toMatchObject({ fired: true, outcome: 'completed' })
    expect(String(res.view_error)).toMatch(/Invalid type/)
  })

  it('a read command checks its --view before contacting Home Assistant', async () => {
    const res = await casita('find', 'porch', '--view', '[')
    expect(res.code).toBe('VIEW_ERROR')
    expect(world.contacts).toBe(0)
  })

  it('with the config `casita init` writes, nothing can be run', async () => {
    rmSync(join(home, 'config.yaml'))
    await casita('init', '--url', `http://127.0.0.1:${port}`)
    const res = await casita('run', 'casita_porch_on', '--execute')
    expect(res.code).toBe('WRITE_NOT_ALLOWED')
    expect(world.posts).toEqual([])
  })

  it('a config whose allow prefix is not a script prefix fails closed', async () => {
    // "scene." once let `scene.x` pass the policy check and then call script.x.
    writeFileSync(
      join(home, 'config.yaml'),
      `ha_url: http://127.0.0.1:${port}\npolicy:\n  write:\n    allow_prefixes: ["scene."]\n`,
    )
    for (const target of ['scene.casita_porch_on', 'casita_porch_on', 'script.other']) {
      const res = await casita('run', target, '--execute')
      expect(res.code, target).toBe('WRITE_NOT_ALLOWED')
    }
    expect(world.posts).toEqual([])
    const doctor = (await casita('doctor', '--skip-network')) as {
      checks: { id: string; status: string }[]
    }
    expect(doctor.checks.find((c) => c.id === 'policy')?.status).toBe('fail')
  })

  it('refuses a script un-exposed since the catalog was cached', async () => {
    await casita('find', 'porch') // builds and caches the catalog while the script is exposed
    world.scripts = DEFAULT_SCRIPTS.map((s) =>
      s.entityId === 'script.casita_porch_on' ? { ...s, exposed: false } : s,
    )
    const res = await casita('run', 'casita_porch_on', '--execute')
    expect(res.code).toBe('NOT_EXPOSED')
    expect(world.posts).toEqual([])
  })

  it('runs the script it checked, after the entity has been renamed', async () => {
    world.scripts = [
      // Created as "evening_scene", later renamed in the UI to script.casita_lights.
      { entityId: 'script.casita_lights', uniqueId: 'evening_scene', exposed: true },
      // A different, unexposed script whose service name is the first one's new entity id.
      { entityId: 'script.front_door_unlock', uniqueId: 'casita_lights', exposed: false },
    ]
    const res = await casita('run', 'casita_lights', '--execute')
    expect(res.result).toMatchObject({ fired: true })
    expect(world.posts.map((p) => p.ranEntity)).toEqual(['script.casita_lights'])
    expect(world.posts[0]?.service).toBe('evening_scene')
  })

  const unanswered = {
    slow: 'a script that outlasts the wait',
    stalled: 'an answer that starts and never finishes',
    error500: 'a call Home Assistant answers with an error',
  } as const
  for (const mode of ['slow', 'stalled', 'error500'] as const) {
    it(`${unanswered[mode]} is outcome-unknown, never retryable`, async () => {
      world.postMode = mode
      const res = await casita('run', 'casita_porch_on', '--execute')
      expect(res.code).toBe('RUN_OUTCOME_UNKNOWN')
      expect(res.retryable).toBe(false)
      expect(String(res.message)).toMatch(/may have run/)
      expect(String(res.message)).toMatch(/script's trace in Home Assistant/)
      if (mode !== 'error500') {
        // Home Assistant took the call and was still working on it: not "unreachable".
        expect(String(res.message)).toMatch(/gave no complete response within 250 ms/)
        expect(String(res.message)).not.toMatch(/unreachable/i)
      }
      expect(world.posts).toHaveLength(1) // it did reach Home Assistant, once
      expect(auditRecords().map((r) => r.event)).toEqual(['dispatching', 'outcome_unknown'])
    })
  }
})
