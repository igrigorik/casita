import { describe, expect, it } from 'vitest'
import type { CatalogEntity, LiveState } from '../lib/types.js'
import { materialize, openDb } from './db.js'
import { EMPTY_POLICY } from './policy.js'
import { searchCatalog } from './search.js'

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
  ent({
    entity_id: 'sensor.planter_soil_moisture',
    name: 'Planter Soil moisture',
    area: 'Living Room',
    device_class: 'moisture',
  }),
  ent({ entity_id: 'light.front_porch', name: 'Front porch', area: 'Front Porch' }),
  // Office room group + a member, for bm25 ranking + segment-match coverage.
  ent({ entity_id: 'light.office', name: 'Office', area: 'Office' }),
  ent({ entity_id: 'light.office_desk', name: 'Office Desk', area: 'Office' }),
]

const states = new Map<string, LiveState>([
  [
    'sensor.car_a_battery_level',
    { state: '48', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'sensor.car_b_battery_level',
    { state: '14', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'sensor.planter_soil_moisture',
    { state: '46.7', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'light.front_porch',
    { state: 'on', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'light.office',
    { state: 'off', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
  [
    'light.office_desk',
    { state: 'off', last_changed: null, last_updated: null, last_reported: null, attributes: {} },
  ],
])

const db = openDb()
materialize(db, entities, states, EMPTY_POLICY)

describe('searchCatalog text', () => {
  it('matches a single token (planter)', () => {
    const r = searchCatalog(db, 'planter', {})
    expect(r.map((e) => e.entity_id)).toContain('sensor.planter_soil_moisture')
    expect(r.length).toBe(1)
  })

  it('narrows with multiple tokens (garage battery)', () => {
    const r = searchCatalog(db, 'garage battery', {})
    const ids = r.map((e) => e.entity_id)
    expect(ids).toContain('sensor.car_a_battery_level')
    expect(ids).toContain('sensor.car_b_battery_level')
    expect(ids).not.toContain('sensor.planter_soil_moisture')
  })

  it('indexes entity_id tokens, not just the name (porch light → front_porch)', () => {
    // The name is "Front porch" (no "light"); the match comes from the
    // entity_id segment `light`. Proves entity_id text is in the FTS index.
    const r = searchCatalog(db, 'porch light', {})
    expect(r.map((e) => e.entity_id)).toContain('light.front_porch')
  })

  it('short-token segment match (car a → car_a, not car_b)', () => {
    // "x" is below the trigram floor, so it falls back to a segment-equality
    // filter against the entity_id parts — it must not leak car_b.
    const r = searchCatalog(db, 'car a', {})
    const ids = r.map((e) => e.entity_id)
    expect(ids).toContain('sensor.car_a_battery_level')
    expect(ids.every((id) => !id.includes('car_b'))).toBe(true)
  })

  it('ranks the bare room group first (office → light.office before light.office_desk)', () => {
    const r = searchCatalog(db, 'office', {})
    expect(r[0]?.entity_id).toBe('light.office')
  })
})

describe('searchCatalog structured + state filters', () => {
  it('filters by domain', () => {
    const r = searchCatalog(db, undefined, { domain: 'light' })
    expect(r.map((e) => e.entity_id).sort()).toEqual([
      'light.front_porch',
      'light.office',
      'light.office_desk',
    ])
  })

  it('filters by area (case-insensitive)', () => {
    const r = searchCatalog(db, undefined, { area: 'garage' })
    expect(r.length).toBe(2)
  })

  it('filters by device_class', () => {
    const r = searchCatalog(db, undefined, { deviceClass: 'moisture' })
    expect(r.map((e) => e.entity_id)).toEqual(['sensor.planter_soil_moisture'])
  })

  it('filters by exact state', () => {
    const r = searchCatalog(db, undefined, { state: 'on' })
    expect(r.map((e) => e.entity_id)).toEqual(['light.front_porch'])
  })

  it('filters by numeric below', () => {
    const r = searchCatalog(db, undefined, { deviceClass: 'battery', below: 20 })
    expect(r.map((e) => e.entity_id)).toEqual(['sensor.car_b_battery_level'])
  })

  it('combines text + numeric', () => {
    const r = searchCatalog(db, 'battery', { above: 40 })
    expect(r.map((e) => e.entity_id)).toEqual(['sensor.car_a_battery_level'])
  })
})
