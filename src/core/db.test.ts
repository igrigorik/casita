// Index/optimization suite for the SQLite search substrate. Each block pins a
// specific behavior of the indexing strategy so we can iterate with confidence.
// Runs on node:sqlite (works flagless on Node 24; the bin shebang carries the
// flag for the Node 22 floor).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CatalogEntity, LiveState } from '../lib/types.js'
import {
  assertReadOnlySelect,
  buildDb,
  eidText,
  find,
  ftsRank,
  loadStates,
  materialize,
  openDb,
  readMeta,
  refreshStates,
  runView,
  segmentsOf,
  tokenize,
} from './db.js'
import { EMPTY_POLICY, type Policy } from './policy.js'

function ent(p: Partial<CatalogEntity> & { entity_id: string }): CatalogEntity {
  return {
    name: p.entity_id,
    domain: p.entity_id.split('.')[0] ?? '',
    aliases: [],
    area_id: null,
    area: null,
    floor: null,
    device_class: null,
    unit: null,
    platform: null,
    entity_category: null,
    exposed: true,
    context: null,
    ...p,
  }
}
function s(state: string): LiveState {
  return {
    state,
    last_changed: new Date().toISOString(),
    last_updated: null,
    last_reported: new Date().toISOString(),
    attributes: {},
  }
}

// Fixture chosen to exercise every discriminator the live eval surfaced.
const entities: CatalogEntity[] = [
  ent({
    entity_id: 'sensor.car_a_battery_level',
    name: 'Car A Battery level',
    area: 'Garage',
    device_class: 'battery',
  }),
  ent({
    entity_id: 'sensor.car_b_battery_level',
    name: 'Car B Battery level',
    area: 'Garage',
    device_class: 'battery',
  }),
  ent({ entity_id: 'light.front_porch', name: 'Front Porch', area: 'Front Porch' }), // "light" only in id
  ent({ entity_id: 'light.office_desk', name: 'Office Desk', area: 'Office' }),
  ent({ entity_id: 'light.office_ceiling', name: 'Office Ceiling', area: 'Office' }),
  ent({
    entity_id: 'binary_sensor.living_room_presence',
    name: 'Living Room Presence',
    area: 'Living Room',
    device_class: 'occupancy',
  }),
  ent({
    entity_id: 'automation.tv_off_after_30m_no_presence',
    name: 'TV off after 30m no presence',
    domain: 'automation',
  }),
  ent({ entity_id: 'media_player.living_room_tv', name: 'Living Room TV', area: 'Living Room' }),
  ent({ entity_id: 'update.home_assistant_core_update', name: 'HA Core Update', domain: 'update' }),
  ent({ entity_id: 'sensor.orphan', name: 'Orphan Sensor', aliases: ['nas box'] }), // null area/dc
]
const states = new Map<string, LiveState>([
  ['sensor.car_a_battery_level', s('66')],
  ['sensor.car_b_battery_level', s('12')],
  ['light.front_porch', s('on')],
  ['light.office_desk', s('on')],
  ['light.office_ceiling', s('off')],
  ['binary_sensor.living_room_presence', s('on')],
  ['automation.tv_off_after_30m_no_presence', s('on')],
  ['media_player.living_room_tv', s('playing')],
  ['update.home_assistant_core_update', s('on')],
  ['sensor.orphan', s('unavailable')],
])

function db() {
  const d = openDb()
  materialize(d, entities, states, EMPTY_POLICY)
  return d
}
const ids = (rows: { entity_id: string }[]) => rows.map((r) => r.entity_id)

describe('tokenize', () => {
  it('splits on any non-alphanumeric and bins by length', () => {
    expect(tokenize('Office Desk')).toEqual({ long: ['office', 'desk'], short: [] })
    expect(tokenize('car-a')).toEqual({ long: ['car'], short: ['a'] })
    expect(tokenize('light.office_ceiling')).toEqual({
      long: ['light', 'office', 'ceiling'],
      short: [],
    })
    expect(tokenize('   ')).toEqual({ long: [], short: [] })
    expect(tokenize('tv')).toEqual({ long: [], short: ['tv'] })
  })
})

describe('eidText / segmentsOf', () => {
  it('normalizes separators to spaces', () => {
    expect(eidText('binary_sensor.living_room_presence')).toBe('binary sensor living room presence')
  })
  it('collects lowercased segments from id and name', () => {
    const segs = segmentsOf('sensor.car_a_battery_level', 'Car A Battery level')
    expect(segs.has('car')).toBe(true)
    expect(segs.has('a')).toBe(true)
    expect(segs.has('battery')).toBe(true)
    expect(segs.has('b')).toBe(false)
  })
})

describe('materialize', () => {
  it('numeric cast: numbers populate state_num, non-numbers are NULL', () => {
    const d = db()
    expect(
      find(d, undefined, { domain: 'sensor' }).find(
        (r) => r.entity_id === 'sensor.car_b_battery_level',
      )?.state_num,
    ).toBe(12)
    expect(find(d, 'office desk')[0]?.state_num).toBeNull()
    d.close()
  })
  it('tolerates null area/device_class/empty aliases', () => {
    const d = db()
    const orphan = find(d, 'orphan')
    expect(ids(orphan)).toEqual(['sensor.orphan'])
    expect(orphan[0]?.area).toBeNull()
    d.close()
  })
})

describe('FTS text matching', () => {
  it('single token, substring (trigram), bm25-ordered (shorter doc ranks higher)', () => {
    const d = db()
    // bm25 favors the shorter doc: "Office Desk" outranks "Office Ceiling".
    expect(ids(find(d, 'office'))).toEqual(['light.office_desk', 'light.office_ceiling'])
    // Equal-length docs tie on bm25 → entity_id tiebreak.
    expect(ids(find(d, 'batt'))).toEqual([
      'sensor.car_a_battery_level',
      'sensor.car_b_battery_level',
    ])
    d.close()
  })
  it('multi-token narrows with AND', () => {
    const d = db()
    expect(ids(find(d, 'office desk'))).toEqual(['light.office_desk'])
    d.close()
  })
  it('indexes entity_id text: "porch light" finds a light whose name lacks "light"', () => {
    const d = db()
    // "light" lives only in the entity_id light.front_porch — was the eval miss.
    expect(ids(find(d, 'porch light'))).toContain('light.front_porch')
    d.close()
  })
  it('case-insensitive', () => {
    const d = db()
    expect(ids(find(d, 'OFFICE DESK'))).toEqual(['light.office_desk'])
    d.close()
  })
  it('alias is searchable', () => {
    const d = db()
    expect(ids(find(d, 'nas box'))).toEqual(['sensor.orphan'])
    d.close()
  })
})

describe('short-token discrimination (the car_a vs car_b fix)', () => {
  it('"car a" returns car_a, not car_b', () => {
    const d = db()
    expect(ids(find(d, 'car a'))).toEqual(['sensor.car_a_battery_level'])
    d.close()
  })
  it('"car b" returns car_b, not car_a', () => {
    const d = db()
    expect(ids(find(d, 'car b'))).toEqual(['sensor.car_b_battery_level'])
    d.close()
  })
  it('short-only query ("tv") matches every entity with a "tv" segment (no bm25 → entity_id order)', () => {
    const d = db()
    // Both legitimately contain a "tv" segment. A <3-char token can't be
    // trigram-ranked, so short-only results fall back to entity_id order.
    expect(ids(find(d, 'tv'))).toEqual([
      'automation.tv_off_after_30m_no_presence',
      'media_player.living_room_tv',
    ])
    d.close()
  })
})

describe('bm25 ranking', () => {
  it('weights name-column matches above id-only matches', () => {
    const d = db()
    // "sensor" is in many entity_ids but in the NAME of only sensor.orphan
    // ("Orphan Sensor") — the name column's higher bm25 weight ranks it first.
    expect(ids(find(d, 'sensor'))[0]).toBe('sensor.orphan')
    d.close()
  })
  it('recall: returns all substring matches (exact order is bm25-internal)', () => {
    const d = db()
    const r = ids(find(d, 'presence'))
    expect(r).toContain('binary_sensor.living_room_presence')
    expect(r).toContain('automation.tv_off_after_30m_no_presence')
    d.close()
  })
})

describe('structured + state filters', () => {
  it('domain / area(ci) / device_class', () => {
    const d = db()
    expect(ids(find(d, undefined, { domain: 'light' })).length).toBe(3)
    expect(find(d, undefined, { area: 'garage' }).length).toBe(2)
    expect(ids(find(d, undefined, { deviceClass: 'occupancy' }))).toEqual([
      'binary_sensor.living_room_presence',
    ])
    d.close()
  })
  it('exact state + numeric below/above', () => {
    const d = db()
    expect(ids(find(d, undefined, { state: 'playing' }))).toEqual(['media_player.living_room_tv'])
    expect(ids(find(d, undefined, { deviceClass: 'battery', below: 20 }))).toEqual([
      'sensor.car_b_battery_level',
    ])
    expect(ids(find(d, 'battery', { above: 40 }))).toEqual(['sensor.car_a_battery_level'])
    d.close()
  })
})

describe('edge cases', () => {
  it('empty / whitespace query → all entities, id order', () => {
    const d = db()
    expect(find(d, '').length).toBe(entities.length)
    expect(find(d, '   ').length).toBe(entities.length)
    expect(ids(find(d, undefined))[0]).toBe('automation.tv_off_after_30m_no_presence') // id order
    d.close()
  })
  it('no match → empty', () => {
    const d = db()
    expect(find(d, 'zzzzznope')).toEqual([])
    d.close()
  })
  it('punctuation query equals its tokenization ("car-a" == "car a")', () => {
    const d = db()
    expect(ids(find(d, 'car-a'))).toEqual(ids(find(d, 'car a')))
    d.close()
  })
  it('injection-y query is inert (bound param) and leaves the table intact', () => {
    const d = db()
    expect(() => find(d, "'; DROP TABLE entities;--")).not.toThrow()
    // table still works
    expect(find(d, undefined, { domain: 'light' }).length).toBe(3)
    d.close()
  })
  it('limit caps results', () => {
    const d = db()
    expect(find(d, undefined, {}, 3).length).toBe(3)
    d.close()
  })
})

describe('ftsRank (direct)', () => {
  it('AND of long tokens, bm25-ranked (shorter doc first)', () => {
    const d = db()
    expect(ftsRank(d, ['office'])).toEqual(['light.office_desk', 'light.office_ceiling'])
    expect(ftsRank(d, ['office', 'desk'])).toEqual(['light.office_desk'])
    expect(ftsRank(d, [])).toEqual([])
    d.close()
  })
})

describe('runView + assertReadOnlySelect', () => {
  it('maintenance view returns typed issues over fresh state', () => {
    const d = db()
    const sql = `SELECT entity_id,
      CASE WHEN device_class='battery' AND state_num < :bat THEN 'low_battery'
           WHEN state IN ('unavailable','unknown') THEN 'offline'
           WHEN domain='update' AND state='on' THEN 'update_available' END AS issue
      FROM entities
      WHERE (device_class='battery' AND state_num < :bat)
         OR state IN ('unavailable','unknown')
         OR (domain='update' AND state='on')
      ORDER BY issue`
    const byId = Object.fromEntries(runView(d, sql, { bat: 20 }).map((r) => [r.entity_id, r.issue]))
    expect(byId['sensor.car_b_battery_level']).toBe('low_battery')
    expect(byId['sensor.orphan']).toBe('offline')
    expect(byId['update.home_assistant_core_update']).toBe('update_available')
    expect(byId['sensor.car_a_battery_level']).toBeUndefined()
    d.close()
  })
  it('stops at the row cap instead of materializing an unbounded result', () => {
    // Endless without a LIMIT. Built with .all() this never returned; the cap has to be
    // applied while stepping, not after.
    const d = openDb()
    const endless =
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c'
    expect(runView(d, endless, {}, 5).map((r) => r.x)).toEqual([1, 2, 3, 4, 5])
    d.close()
  })
  it('allows SELECT/WITH; rejects mutation, multi-statement, PRAGMA, ATTACH', () => {
    expect(() => assertReadOnlySelect('SELECT 1')).not.toThrow()
    expect(() => assertReadOnlySelect('WITH x AS (SELECT 1) SELECT * FROM x')).not.toThrow()
    for (const bad of [
      'DELETE FROM entities',
      'DROP TABLE entities',
      'SELECT 1; DELETE FROM entities',
      'PRAGMA table_info(entities)',
      "ATTACH DATABASE 'x' AS y",
      'UPDATE entities SET state=1',
    ]) {
      expect(() => assertReadOnlySelect(bad), bad).toThrow()
    }
  })
})

describe('persistence (the DB is a cache reused across calls)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'casita-db-'))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const build = (path: string) => {
    const db = openDb(path)
    buildDb(db, {
      entities,
      areas: { garage: { name: 'Garage', floor: null } },
      states: new Map([['sensor.car_a_battery_level', s('48')]]),
      haUrl: 'http://ha',
      catalogTtlS: 3600,
      stateTtlS: 30,
      policy: EMPTY_POLICY,
    })
    return db
  }

  it('survives close + reopen: FTS index queryable without rebuild', () => {
    const path = join(home, 'casita.db')
    build(path).close() // "call 1": build + exit

    const db = openDb(path, { readOnly: true }) // "call 2": fresh process, read-only
    const r = find(db, 'office')
    expect(r.map((x) => x.entity_id)).toEqual(['light.office_desk', 'light.office_ceiling'])
    const meta = readMeta(db)
    expect(meta?.entity_count).toBe(entities.length)
    expect(meta?.ha_url).toBe('http://ha')
    db.close()
  })

  it('the read-only connection is the real mutation boundary (write throws)', () => {
    const path = join(home, 'casita.db')
    build(path).close()
    const ro = openDb(path, { readOnly: true })
    // assertReadOnlySelect is a friendly pre-check; THIS is the hard guarantee:
    // even a statement that slips past it cannot mutate a read-only connection.
    expect(() => ro.exec("UPDATE entities SET state='hacked'")).toThrow()
    expect(() => ro.exec('DELETE FROM entities')).toThrow()
    expect(find(ro, 'office').length).toBe(2) // reads still work
    ro.close()
  })

  it('both connections set busy_timeout so concurrent access waits, not SQLITE_BUSY', () => {
    // Regression: a cold-start detached refresh can hold the write lock while a
    // foreground command reads/writes. Without busy_timeout on BOTH handles the
    // contender surfaces "database is locked", which an agent misreads as "no
    // data" (e.g. `actions` → empty allowlist). Both must WAIT for the lock.
    const path = join(home, 'casita.db')
    build(path).close()
    const rw = openDb(path)
    const ro = openDb(path, { readOnly: true })
    expect(rw.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 5000 })
    expect(ro.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 5000 })
    rw.close()
    ro.close()
  })

  it('refreshStates overwrites the snapshot in place + restamps state_fetched_at', () => {
    const path = join(home, 'casita.db')
    const db = build(path)
    const before = readMeta(db)?.state_fetched_at

    // New snapshot: battery dropped to 9, a second entity now reporting.
    refreshStates(
      db,
      new Map([
        ['sensor.car_a_battery_level', s('9')],
        ['sensor.car_b_battery_level', s('77')],
      ]),
      EMPTY_POLICY,
      new Date(Date.parse(before as string) + 5000),
    )

    const states = loadStates(db)
    expect(states.get('sensor.car_a_battery_level')?.state).toBe('9')
    expect(states.get('sensor.car_b_battery_level')?.state).toBe('77')
    // metadata + FTS untouched by a fast-clock refresh
    expect(find(db, 'office').length).toBe(2)
    expect(readMeta(db)?.state_fetched_at).not.toBe(before)
    // numeric predicate sees the fresh value
    expect(find(db, undefined, { below: 20 }).map((r) => r.entity_id)).toEqual([
      'sensor.car_a_battery_level',
    ])
    db.close()
  })
})

describe('readable-universe redaction (security boundary)', () => {
  const denySecret: Policy = {
    read: { denyDomains: [], denyEntities: ['*secret*'] },
    write: { allowPrefixes: [], denyDomains: [], denyEntities: [] },
  }
  const live = (state: string, attrs: Record<string, unknown>): LiveState => ({
    state,
    last_changed: null,
    last_updated: null,
    last_reported: null,
    attributes: attrs,
  })

  it('materialize stores live values ONLY for readable entities (no GPS/secret leak via raw SQL)', () => {
    const d = openDb()
    const ents: CatalogEntity[] = [
      ent({ entity_id: 'sensor.ok', name: 'OK', device_class: 'battery' }), // exposed → readable
      ent({ entity_id: 'person.someone', name: 'Someone', exposed: false }), // unexposed → redacted
      ent({ entity_id: 'sensor.secret_pin', name: 'Secret' }), // exposed but read-denied → redacted
    ]
    const states = new Map<string, LiveState>([
      ['sensor.ok', live('55', { foo: 'bar' })],
      ['person.someone', live('home', { latitude: 37.1, longitude: -122.2 })],
      ['sensor.secret_pin', live('on', { pin: '1234' })],
    ])
    materialize(d, ents, states, denySecret)
    const row = (id: string) =>
      d.prepare('SELECT state, state_num, attrs FROM entities WHERE entity_id=?').get(id) as {
        state: string | null
        state_num: number | null
        attrs: string
      }
    // readable: full state + attrs
    expect(row('sensor.ok').state).toBe('55')
    expect(JSON.parse(row('sensor.ok').attrs)).toEqual({ foo: 'bar' })
    // unexposed: state + attrs redacted — the person.* GPS exploit is closed
    expect(row('person.someone').state).toBeNull()
    expect(row('person.someone').attrs).toBe('{}')
    // exposed-but-read-denied: also redacted
    expect(row('sensor.secret_pin').state).toBeNull()
    expect(row('sensor.secret_pin').attrs).toBe('{}')
    // metadata is preserved for census/rollup/doctor
    const meta = d
      .prepare('SELECT name, exposed FROM entities WHERE entity_id=?')
      .get('person.someone') as {
      name: string
      exposed: number
    }
    expect(meta.name).toBe('Someone')
    d.close()
  })

  it('refreshStates re-applies the gate: a now-read-denied entity gets its state NULLed', () => {
    const d = openDb()
    materialize(
      d,
      [ent({ entity_id: 'sensor.secret_pin', name: 'Secret' })],
      new Map(),
      EMPTY_POLICY,
    )
    // first refresh under a permissive policy → state present
    refreshStates(d, new Map([['sensor.secret_pin', live('42', { pin: '1' })]]), EMPTY_POLICY)
    expect(
      (
        d.prepare("SELECT state FROM entities WHERE entity_id='sensor.secret_pin'").get() as {
          state: string | null
        }
      ).state,
    ).toBe('42')
    // tighten the read-deny → next refresh redacts it (no stale value left behind)
    refreshStates(d, new Map([['sensor.secret_pin', live('43', { pin: '2' })]]), denySecret)
    const r = d
      .prepare("SELECT state, attrs FROM entities WHERE entity_id='sensor.secret_pin'")
      .get() as {
      state: string | null
      attrs: string
    }
    expect(r.state).toBeNull()
    expect(r.attrs).toBe('{}')
    d.close()
  })
})
