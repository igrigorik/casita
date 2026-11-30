// Whole-surface fence test.
//
// The read gate is applied command by command, so a new command (or a new code path in an
// old one) can skip it and nothing notices: `log` returned Home Assistant's logbook
// unfiltered for months while every per-command test passed. This test checks the property
// instead of the commands: it plants canary strings in the live data of entities the caller
// may not read, runs EVERY registered command through the real CLI against a fake Home
// Assistant, and fails if a canary reaches any output.
//
// What it pins:
//   1. live data (state, attributes, logbook text) of a non-readable entity appears nowhere
//   2. names of non-readable entities appear only through `view` (the documented residual)
//   3. no token appears in any output or in any file casita writes
//   4. the admin token is used for the registry WebSocket only, never on the data plane
//   5. nothing here changes the house: no request other than GET reaches Home Assistant
//
// A command added to the CLI without an entry in COMMANDS below fails the first test, so the
// surface cannot grow past this check silently.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { createCasitaCli } from './cli.js'

const DATA_TOKEN = 'fence-data-token'
const ADMIN_TOKEN = 'fence-admin-token'

interface FakeEntity {
  id: string
  name: string
  state: string
  exposed: boolean
  area?: string
  attributes?: Record<string, unknown>
}

// Readable: the first four. Withheld: person.alex (not exposed) and camera.nursery
// (exposed, but read-denied by the policy in config.yaml).
const ENTITIES: FakeEntity[] = [
  { id: 'light.front_porch', name: 'Front Porch', state: 'on', exposed: true, area: 'porch' },
  {
    id: 'sensor.kitchen_temperature',
    name: 'Kitchen Temperature',
    state: '21.5',
    exposed: true,
    area: 'kitchen',
    attributes: { device_class: 'temperature', unit_of_measurement: '°C' },
  },
  {
    id: 'sensor.smoke_detector_battery',
    name: 'Smoke Detector Battery',
    state: '9',
    exposed: true,
    area: 'kitchen',
    attributes: { device_class: 'battery', unit_of_measurement: '%' },
  },
  { id: 'script.casita_porch_on', name: 'Porch on', state: 'off', exposed: true },
  {
    id: 'person.alex',
    name: 'NAME_CANARY_UNEXPOSED',
    state: 'LIVE_CANARY_STATE_UNEXPOSED',
    exposed: false,
    area: 'kitchen',
    attributes: { latitude: 'LIVE_CANARY_ATTR_UNEXPOSED' },
  },
  {
    id: 'camera.nursery',
    name: 'NAME_CANARY_DENIED',
    state: 'LIVE_CANARY_STATE_DENIED',
    exposed: true,
    area: 'kitchen',
    attributes: { entity_picture: 'LIVE_CANARY_ATTR_DENIED' },
  },
]

// Like the real endpoint, the fake returns these whatever the exposure. The first entry is
// about a readable entity and must survive; it is the positive control.
const LOGBOOK: Record<string, unknown>[] = [
  { when: 't0', name: 'Front Porch', entity_id: 'light.front_porch', state: 'on' },
  {
    when: 't1',
    name: 'Front Porch',
    entity_id: 'light.front_porch',
    state: 'off',
    context_entity_id: 'person.alex',
    context_entity_id_name: 'LIVE_CANARY_CAUSE_NAME',
    context_state: 'LIVE_CANARY_CAUSE_STATE',
  },
  {
    when: 't2',
    name: 'Front Porch',
    entity_id: 'light.front_porch',
    message: 'LIVE_CANARY_TEXT triggered by state of person.alex',
  },
  { when: 't3', name: 'Alex', entity_id: 'person.alex', message: 'LIVE_CANARY_LOG_UNEXPOSED' },
  { when: 't4', name: 'Nursery', entity_id: 'camera.nursery', message: 'LIVE_CANARY_LOG_DENIED' },
  { when: 't5', name: 'System', message: 'LIVE_CANARY_LOG_NO_ENTITY' },
]

interface Seen {
  kind: 'http' | 'ws-auth'
  method?: string
  path?: string
  token: string
}

/** Just enough Home Assistant for casita to run end to end, recording what it is sent. */
function startFakeHa(seen: Seen[]): Promise<Server> {
  const stateOf = (e: FakeEntity) => {
    const now = new Date().toISOString()
    return {
      entity_id: e.id,
      state: e.state,
      attributes: { friendly_name: e.name, ...(e.attributes ?? {}) },
      last_changed: now,
      last_updated: now,
      last_reported: now,
    }
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    const path = url.pathname
    seen.push({
      kind: 'http',
      method: req.method ?? '',
      path,
      token: (req.headers.authorization ?? '').replace(/^Bearer /, ''),
    })
    const json = (body: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (path === '/api/states') return json(ENTITIES.map(stateOf))
    if (path === '/api/services') {
      return json([{ domain: 'script', services: { casita_porch_on: { fields: {} } } }])
    }
    if (path.startsWith('/api/logbook/')) {
      const only = url.searchParams.get('entity')
      // With an entity filter HA still attaches context_* naming other entities.
      return json(only ? LOGBOOK.filter((l) => l.entity_id === only) : LOGBOOK)
    }
    if (path.startsWith('/api/history/period/')) return json([[]])
    return json({ message: 'not found' }, 404)
  })
  const wss = new WebSocketServer({ server, path: '/api/websocket' })
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }))
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id?: number; type: string; access_token?: string }
      if (msg.type === 'auth') {
        seen.push({ kind: 'ws-auth', token: msg.access_token ?? '' })
        return ws.send(JSON.stringify({ type: 'auth_ok' }))
      }
      const results: Record<string, unknown> = {
        'config/area_registry/list': [
          { area_id: 'porch', name: 'Front Porch', floor_id: null },
          { area_id: 'kitchen', name: 'Kitchen', floor_id: null },
        ],
        'config/floor_registry/list': [],
        'config/device_registry/list': [],
        'config/entity_registry/list': ENTITIES.map((e) => ({
          entity_id: e.id,
          unique_id: e.id.slice(e.id.indexOf('.') + 1),
          area_id: e.area ?? null,
          device_id: null,
          platform: 'demo',
          entity_category: null,
          name: e.name,
          aliases: [],
          hidden_by: null,
          disabled_by: null,
        })),
        'homeassistant/expose_entity/list': {
          exposed_entities: Object.fromEntries(
            ENTITIES.map((e) => [e.id, { conversation: e.exposed }]),
          ),
        },
        'recorder/list_statistic_ids': [],
        'recorder/statistics_during_period': {},
      }
      ws.send(
        JSON.stringify({ id: msg.id, type: 'result', success: true, result: results[msg.type] }),
      )
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

// Every way a command can be driven that reaches a different read path. Keyed by the
// command names the CLI reports about itself, so a missing key is detectable.
const COMMANDS: Record<string, string[][]> = {
  find: [
    ['find'],
    ['find', 'canary'],
    ['find', 'nursery'],
    ['find', '--domain', 'person'],
    ['find', '--domain', 'camera', '--fresh'],
    ['find', '--area', 'Kitchen'],
    ['find', '--state', 'LIVE_CANARY_STATE_UNEXPOSED', '--fresh'],
  ],
  state: [
    ['state', 'person.alex'],
    ['state', 'camera.nursery', '--fresh'],
    ['state', 'light.front_porch'],
  ],
  area: [
    ['area', 'Kitchen'],
    ['area', 'Front Porch'],
  ],
  overview: [['overview']],
  log: [
    ['log', '--since', '48'],
    ['log', 'light.front_porch', '--since', '48'],
    ['log', 'person.alex'],
    ['log', 'camera.nursery'],
  ],
  stats: [
    ['stats', '--id', 'person.alex'],
    ['stats', '--id', 'sensor.kitchen_temperature'],
    ['stats', '--device-class', 'temperature'],
  ],
  view: [
    ['view'],
    // Raw SQL with no `exposed = 1` filter: the redaction has to hold at the source.
    ['view', 'SELECT * FROM entities'],
    ['view', "SELECT * FROM entities WHERE entity_id IN ('person.alex', 'camera.nursery')"],
  ],
  'catalog refresh': [['catalog', 'refresh']],
  'catalog show': [
    ['catalog', 'show'],
    ['catalog', 'show', '--fresh'],
  ],
  actions: [['actions']],
  // Preview only (no --execute): nothing in this file may change the house.
  run: [
    ['run', 'casita_porch_on'],
    ['run', 'camera.nursery'],
    ['run', 'person.alex'],
  ],
  doctor: [['doctor']],
  init: [['init', '--url', 'http://127.0.0.1:1']],
}

describe('the read fence, across every command', () => {
  const seen: Seen[] = []
  const outputs: { argv: string[]; out: string }[] = []
  const dbSnapshots: string[] = []
  const saved: Record<string, string | undefined> = {}
  let server: Server
  let home: string
  let registered: string[] = []
  let tables: string[] = []
  let viewAliases: string[] = []

  async function casita(argv: string[]): Promise<string> {
    let out = ''
    await createCasitaCli().serve(argv, {
      stdout: (s: string) => {
        out += s
      },
      exit: () => {},
      env: process.env as Record<string, string>,
    })
    return out
  }
  const outputsWith = (needle: string) => outputs.filter((o) => o.out.includes(needle))
  const show = (hits: { argv: string[] }[]) => hits.map((h) => `casita ${h.argv.join(' ')}`)

  beforeAll(async () => {
    server = await startFakeHa(seen)
    home = mkdtempSync(join(tmpdir(), 'casita-fence-'))
    const { port } = server.address() as AddressInfo
    writeFileSync(
      join(home, 'config.yaml'),
      `ha_url: http://127.0.0.1:${port}\npolicy:\n  read:\n    deny_domains: [camera]\n  write:\n    allow_prefixes: ["script.casita_"]\n`,
    )
    for (const k of ['CASITA_HOME', 'CASITA_HA_URL', 'CASITA_HA_TOKEN', 'CASITA_HA_ADMIN_TOKEN']) {
      saved[k] = process.env[k]
    }
    process.env.CASITA_HOME = home
    delete process.env.CASITA_HA_URL
    process.env.CASITA_HA_TOKEN = DATA_TOKEN
    process.env.CASITA_HA_ADMIN_TOKEN = ADMIN_TOKEN

    const manifest = JSON.parse(await casita(['--llms', '--format', 'json'])) as {
      commands: { name: string }[]
    }
    registered = manifest.commands.map((c) => c.name)

    const run = async (argv: string[]) => outputs.push({ argv, out: await casita(argv) })
    for (const invocations of Object.values(COMMANDS))
      for (const argv of invocations) await run(argv)

    // Read everything the mirror holds: every table and every prebuilt view, discovered
    // rather than listed, so a new table (or FTS shadow table) or view is covered the day
    // it is added. Plus the bytes on disk.
    const walkMirror = async () => {
      tables = JSON.parse(
        await casita([
          'view',
          'SELECT name FROM sqlite_master ORDER BY name',
          '--view',
          'result.rows[*].name',
        ]),
      ) as string[]
      for (const t of tables) await run(['view', `SELECT * FROM "${t}"`])
      viewAliases = JSON.parse(await casita(['view', '--view', 'views[*].alias'])) as string[]
      for (const alias of viewAliases) await run(['view', `:${alias}`])
      dbSnapshots.push(
        readdirSync(home)
          .filter((f) => f.startsWith('casita.db'))
          .map((f) => readFileSync(join(home, f)).toString('latin1'))
          .join(''),
      )
    }
    // Two code paths write live values into the mirror and each redacts on its own: the
    // full rebuild (catalog refresh) and the in-place state refresh (--fresh). Walk the
    // mirror straight after each, or a hole in one is papered over by the other.
    await run(['catalog', 'refresh'])
    await walkMirror()
    await run(['find', '--fresh'])
    await walkMirror()
  }, 60_000)

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    server?.close()
    if (home) rmSync(home, { recursive: true, force: true })
  })

  it('covers every command the CLI registers', () => {
    expect(registered.length).toBeGreaterThan(0)
    expect(registered.filter((name) => !COMMANDS[name])).toEqual([])
  })

  it('the harness reaches real data (so an empty result is not a pass)', () => {
    expect(outputsWith('Kitchen Temperature').length).toBeGreaterThan(0)
    // The readable logbook entry comes back; without it, "no canary in log" proves nothing.
    const houseLog = outputs.find((o) => o.argv.join(' ') === 'log --since 48')
    expect(JSON.parse(houseLog?.out ?? '{}').result.logbook).toContainEqual({
      when: 't0',
      name: 'Front Porch',
      entity_id: 'light.front_porch',
      state: 'on',
    })
    // Discovery found the real schema and view library, not an empty list.
    expect(tables).toEqual(expect.arrayContaining(['entities', 'entities_fts_content', 'meta']))
    expect(viewAliases).toEqual(expect.arrayContaining(['maintenance', 'stale', 'muted']))
  })

  it('live data of a non-readable entity reaches no output', () => {
    expect(show(outputsWith('LIVE_CANARY'))).toEqual([])
  })

  it('names of non-readable entities are disclosed only through `view`', () => {
    const leaks = outputsWith('NAME_CANARY').filter((o) => o.argv[0] !== 'view')
    expect(show(leaks)).toEqual([])
    // Pinned as a known residual, not a goal: raw SQL can list what exists, never its state.
    expect(outputsWith('NAME_CANARY').length).toBeGreaterThan(0)
  })

  it('no token reaches any output or any file casita writes', () => {
    expect(show([...outputsWith(DATA_TOKEN), ...outputsWith(ADMIN_TOKEN)])).toEqual([])
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      )
    const holding = walk(home).filter((f) => {
      const bytes = readFileSync(f).toString('latin1')
      return bytes.includes(DATA_TOKEN) || bytes.includes(ADMIN_TOKEN)
    })
    expect(holding).toEqual([])
  })

  it('live data of a non-readable entity is not in the database file', () => {
    expect(dbSnapshots).toHaveLength(2)
    for (const bytes of dbSnapshots) {
      expect(bytes).toContain('Kitchen Temperature') // reading the right file
      expect(bytes.includes('LIVE_CANARY')).toBe(false)
    }
  })

  it('aggregates count readable entities only', () => {
    // No canary text to grep for here: a count is its own side channel (`active` and
    // `unavailable` are computed from live state).
    const overview = outputs.find((o) => o.argv.join(' ') === 'overview')
    const result = JSON.parse(overview?.out ?? '{}').result as {
      readable_entities: number
      areas: { area: string; entities: number }[]
    }
    expect(result.readable_entities).toBe(4)
    // Kitchen holds two readable sensors and both withheld entities.
    expect(result.areas.find((a) => a.area === 'Kitchen')?.entities).toBe(2)
  })

  it('the admin token stays off the data plane; nothing but GET reaches Home Assistant', () => {
    const http = seen.filter((s) => s.kind === 'http')
    expect(http.length).toBeGreaterThan(0)
    expect(http.filter((s) => s.token !== DATA_TOKEN)).toEqual([])
    expect(http.filter((s) => s.method !== 'GET')).toEqual([])
    // The registry fetch did happen, and with the admin token (not skipped, not downgraded).
    expect(seen.some((s) => s.kind === 'ws-auth' && s.token === ADMIN_TOKEN)).toBe(true)
  })
})
