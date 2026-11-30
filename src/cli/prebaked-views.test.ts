// Output tests for the prebaked view SQL (views/*.sql), run against a SYNTHETIC
// fixture. The fixture uses GENERIC device-type identifiers (purifier_a, car_a,
// panel_main, ...) -- deliberately NOT real entity_ids/names/rooms, so it leaks
// no house topology. The views key only on structural signals (entity_id pattern
// suffixes like _water_level / _power_minute_average, device_class, domain,
// platform), so generic names exercise the logic identically. The live casita.db
// stays a local exploration tool, never a committed fixture.

import { describe, expect, it } from 'vitest'
import { materialize, openDb, runView } from '../core/db.js'
import { EMPTY_POLICY } from '../core/policy.js'
import type { CatalogEntity, LiveState } from '../lib/types.js'
import { bindParams, resolveSqlSource } from './sql-view.js'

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
// Liveness (last_reported) is orthogonal to value-stability (last_changed): a
// healthy sensor can sit at a steady value (old lc) while still reporting (fresh
// lr). So lr defaults to NOW (fresh/alive); fixtures override it to go silent.
const ago = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString()
type StOpts = { attrs?: Record<string, unknown>; lc?: string; lr?: string }
const st = (state: string, opts: StOpts = {}): LiveState => ({
  state,
  last_changed: opts.lc ?? '2026-06-02T12:00:00Z',
  last_updated: null,
  last_reported: opts.lr ?? new Date().toISOString(),
  attributes: opts.attrs ?? {},
})

// --- Synthetic fixture: every view discriminator, generic names (no topology) ---
const FIXTURE: Array<[CatalogEntity, string, StOpts?]> = [
  // Humidifier/purifier: water tank (refill) + filter & wick (replace), mis-tagged battery.
  [
    ent({
      entity_id: 'sensor.purifier_a_water_level',
      device_class: 'battery',
      unit: '%',
      platform: 'aircare',
    }),
    '0',
  ],
  [
    ent({
      entity_id: 'sensor.purifier_a_filter_life',
      device_class: 'battery',
      unit: '%',
      platform: 'aircare',
    }),
    '38',
  ],
  [
    ent({
      entity_id: 'sensor.purifier_a_wick_life',
      device_class: 'battery',
      unit: '%',
      platform: 'aircare',
    }),
    '86',
  ],
  [
    ent({
      entity_id: 'sensor.purifier_b_filter_life',
      device_class: 'battery',
      unit: '%',
      platform: 'aircare',
    }),
    'unavailable',
  ],
  // HVAC filter/pad + printer toner: consumables with NO device_class (pattern-only).
  [ent({ entity_id: 'sensor.hvac_filter_remaining', unit: '%', platform: 'hvac' }), '40'],
  [ent({ entity_id: 'sensor.hvac_humidifier_remaining', unit: '%', platform: 'hvac' }), '93'],
  [
    ent({ entity_id: 'sensor.printer_black_toner_remaining', unit: '%', platform: 'printer' }),
    '99',
  ],
  // Real batteries: low, ok, unknown, plant probe.
  [
    ent({
      entity_id: 'sensor.dimmer_a_battery',
      device_class: 'battery',
      unit: '%',
      platform: 'lighting',
    }),
    '1',
  ],
  [
    ent({
      entity_id: 'sensor.doorbell_battery',
      device_class: 'battery',
      unit: '%',
      platform: 'camera',
    }),
    '95',
  ],
  [
    ent({
      entity_id: 'sensor.camera_a_battery',
      device_class: 'battery',
      unit: '%',
      platform: 'camera',
    }),
    'unknown',
  ],
  [
    ent({
      entity_id: 'sensor.plant_probe_battery_level',
      device_class: 'battery',
      unit: '%',
      platform: 'diy',
    }),
    '92',
  ],
  // EV: SOC + charge-limit -- mis-tagged battery, MUST be excluded (fleet view owns vehicles).
  [
    ent({
      entity_id: 'sensor.car_a_battery_level',
      device_class: 'battery',
      unit: '%',
      platform: 'tesla_fleet',
    }),
    '26',
  ],
  [
    ent({
      entity_id: 'number.car_a_charge_limit',
      device_class: 'battery',
      unit: '%',
      platform: 'tesla_fleet',
    }),
    '70',
  ],
  // Energy: power circuits (energy view), incl. equipment area + a sub-min idle one.
  [
    ent({
      entity_id: 'sensor.panel_main_power_minute_average',
      name: 'Panel Main Power Minute Average',
      area: 'Garage',
      platform: 'emporia_vue',
      unit: 'W',
    }),
    '5513',
  ],
  [
    ent({
      entity_id: 'sensor.compressor_power_minute_average',
      name: 'Compressor Power Minute Average',
      area: 'Utility',
      platform: 'emporia_vue',
      unit: 'W',
    }),
    '3322',
  ],
  [
    ent({
      entity_id: 'sensor.blower_power_minute_average',
      name: 'Blower Power Minute Average',
      area: 'Utility',
      platform: 'emporia_vue',
      unit: 'W',
    }),
    '686',
  ],
  [
    ent({
      entity_id: 'sensor.appliance_power_minute_average',
      name: 'Appliance Power Minute Average',
      platform: 'emporia_vue',
      unit: 'W',
    }),
    '5',
  ],
  // Energy (kWh) -- NOT a power circuit, must NOT appear in energy view.
  [
    ent({
      entity_id: 'sensor.compressor_energy_today',
      name: 'Compressor Energy Today',
      platform: 'emporia_vue',
      unit: 'kWh',
    }),
    '4.2',
  ],
  // Non-Emporia power sensor -- must NOT appear in energy view.
  [
    ent({ entity_id: 'sensor.misc_power', device_class: 'power', platform: 'meter', unit: 'W' }),
    '900',
  ],

  // --- comfort: climate zones (range band, single setpoint, off, no-current) ---
  // Dual-setpoint (heat_cool) band, in-band -> drift 0.
  [
    ent({
      entity_id: 'climate.zone_a',
      name: 'Zone A',
      area: 'Living Room',
      domain: 'climate',
      platform: 'hvac',
    }),
    'heat_cool',
    {
      attrs: {
        current_temperature: 23.9,
        target_temp_low: 21.1,
        target_temp_high: 23.9,
        current_humidity: 46,
      },
    },
  ],
  // Single-setpoint zone, running warm -> drift +1.5.
  [
    ent({
      entity_id: 'climate.zone_b',
      name: 'Zone B',
      area: 'Bedroom',
      domain: 'climate',
      platform: 'thermostat',
    }),
    'heat_cool',
    { attrs: { current_temperature: 23.1, temperature: 21.6, current_humidity: 43 } },
  ],
  // Off appliance reading its idle max setpoint -> drift NULL (not chasing it).
  [
    ent({ entity_id: 'climate.zone_c', name: 'Zone C', domain: 'climate', platform: 'heater' }),
    'off',
    { attrs: { current_temperature: 33, temperature: 110 } },
  ],
  // Structure-level rollup with no current reading -> excluded.
  [
    ent({
      entity_id: 'climate.structure',
      name: 'Structure',
      domain: 'climate',
      platform: 'thermostat',
    }),
    'heat_cool',
    { attrs: { current_temperature: null, temperature: 23.6 } },
  ],
  // Vehicle climate -> excluded (fleet view owns cars).
  [
    ent({
      entity_id: 'climate.car_a_climate',
      name: 'Car A Climate',
      domain: 'climate',
      platform: 'tesla_fleet',
    }),
    'off',
    { attrs: { current_temperature: 34 } },
  ],

  // --- air: pm2.5 / pm10 / voc / aqi, incl. an offline (unavailable) purifier ---
  [
    ent({
      entity_id: 'sensor.purifier_a_pm_2_5',
      name: 'Purifier A PM 2.5',
      area: 'Bedroom',
      device_class: 'pm25',
      unit: 'µg/m³',
      platform: 'aircare',
    }),
    '0',
  ],
  [
    ent({
      entity_id: 'sensor.purifier_b_pm_2_5',
      name: 'Purifier B PM 2.5',
      area: 'Den',
      device_class: 'pm25',
      unit: 'µg/m³',
      platform: 'aircare',
    }),
    'unavailable',
  ],
  [
    ent({
      entity_id: 'sensor.purifier_a_pm_10',
      name: 'Purifier A PM 10',
      area: 'Bedroom',
      device_class: 'pm10',
      unit: 'µg/m³',
      platform: 'aircare',
    }),
    '0',
  ],
  [
    ent({
      entity_id: 'sensor.purifier_a_voc',
      name: 'Purifier A VOC',
      area: 'Bedroom',
      device_class: 'volatile_organic_compounds_parts',
      unit: 'ppb',
      platform: 'aircare',
    }),
    '273',
  ],
  [
    ent({
      entity_id: 'sensor.outdoor_aqi',
      name: 'Outdoor AQI',
      area: 'Backyard',
      unit: 'aqi',
      platform: 'airmon',
    }),
    '12',
  ],

  // --- grounds: rainbird zones (one running) + delay + sensor + plant ---
  [
    ent({
      entity_id: 'switch.zone_1',
      name: 'Zone 1',
      area: 'Front Yard',
      domain: 'switch',
      platform: 'rainbird',
    }),
    'off',
  ],
  [
    ent({
      entity_id: 'switch.zone_2',
      name: 'Zone 2',
      area: 'Backyard',
      domain: 'switch',
      platform: 'rainbird',
    }),
    'on',
  ],
  [
    ent({
      entity_id: 'number.controller_rain_delay',
      name: 'Rain delay',
      area: 'Garage',
      domain: 'number',
      platform: 'rainbird',
      unit: 'd',
    }),
    '0',
  ],
  [
    ent({
      entity_id: 'binary_sensor.controller_rainsensor',
      name: 'Rain sensor',
      area: 'Garage',
      domain: 'binary_sensor',
      platform: 'rainbird',
    }),
    'off',
  ],
  [
    ent({
      entity_id: 'plant.houseplant',
      name: 'Houseplant',
      area: 'Living Room',
      domain: 'plant',
      platform: 'plant',
    }),
    'ok',
  ],

  // --- fleet: awake car (live) vs asleep car (unknown -> suppressed) ---
  [
    ent({
      entity_id: 'sensor.car_a_battery_range',
      name: 'Car A Battery range',
      domain: 'sensor',
      platform: 'tesla_fleet',
      unit: 'km',
    }),
    '120',
  ],
  [
    ent({
      entity_id: 'sensor.car_a_charging',
      name: 'Car A Charging',
      domain: 'sensor',
      platform: 'tesla_fleet',
    }),
    'disconnected',
  ],
  [
    ent({
      entity_id: 'sensor.car_a_inside_temperature',
      name: 'Car A Inside temperature',
      domain: 'sensor',
      platform: 'tesla_fleet',
      unit: '°C',
    }),
    '34',
  ],
  [
    ent({
      entity_id: 'lock.car_a_lock',
      name: 'Car A Lock',
      domain: 'lock',
      platform: 'tesla_fleet',
    }),
    'locked',
  ],
  [
    ent({
      entity_id: 'sensor.car_b_battery_range',
      name: 'Car B Battery range',
      domain: 'sensor',
      platform: 'tesla_fleet',
      unit: 'km',
    }),
    'unavailable',
  ],

  // --- health: connectivity sensors (offline real device; online; tesla excluded) ---
  [
    ent({
      entity_id: 'binary_sensor.camera_a_online',
      name: 'Camera A Online',
      area: 'Den',
      domain: 'binary_sensor',
      device_class: 'connectivity',
      platform: 'camera',
    }),
    'off',
    { lc: '2026-06-02T02:00:00Z' },
  ],
  [
    ent({
      entity_id: 'binary_sensor.probe_a_online',
      name: 'Probe A Online',
      area: 'Living Room',
      domain: 'binary_sensor',
      device_class: 'connectivity',
      platform: 'diy',
    }),
    'off',
    { lc: '2026-06-02T09:00:00Z' },
  ],
  [
    ent({
      entity_id: 'binary_sensor.purifier_a_online',
      name: 'Purifier A Online',
      area: 'Bedroom',
      domain: 'binary_sensor',
      device_class: 'connectivity',
      platform: 'aircare',
    }),
    'on',
  ],
  [
    ent({
      entity_id: 'binary_sensor.car_a_status',
      name: 'Car A Status',
      domain: 'binary_sensor',
      device_class: 'connectivity',
      platform: 'tesla_fleet',
    }),
    'off',
  ],

  // --- context: normal_states muting + advisory text (generic, no topology) ---
  // Switched-circuit light: 'unavailable' = off = normal -> muted in maintenance + stale.
  [
    ent({
      entity_id: 'light.lamp_switched_circuit',
      name: 'Lamp Switched Circuit',
      domain: 'light',
      platform: 'bulb',
      context: {
        text: 'switched circuit; unavailable = off',
        normal_states: ['unavailable'],
      },
    }),
    'unavailable',
    { lc: '2026-05-20T00:00:00Z' }, // old enough to also look stale
  ],
  // Printer ink: 'unavailable'/'unknown' normal -> muted.
  [
    ent({
      entity_id: 'sensor.printer_a_ink_level',
      name: 'Printer A Ink Level',
      platform: 'printer',
      context: {
        text: 'printer sleeps; unavailable normal',
        normal_states: ['unavailable', 'unknown'],
      },
    }),
    'unavailable',
    { lc: '2026-05-20T00:00:00Z' },
  ],
  // Deep-sleep connectivity sensor, ALIVE-AWARE (max_silence_h): 'off' between ~12h
  // wakes is normal AS LONG AS it keeps reporting. Healthy here (reported 8h ago < 24h)
  // -> state_normal=1 -> muted in :health/:stale, listed in :muted (the real PLT-1 case).
  [
    ent({
      entity_id: 'binary_sensor.plant_a_online',
      name: 'Plant A Online',
      area: 'Living Room',
      domain: 'binary_sensor',
      device_class: 'connectivity',
      platform: 'diy',
      context: {
        text: 'deep-sleep sensor; off between wakes is normal',
        normal_states: ['off'],
        max_silence_h: 24,
      },
    }),
    'off',
    { lr: ago(8) },
  ],
  // Same deep-sleeper, but DEAD: silent 48h > its 24h window -> alive-aware mute breaks
  // (state_normal=0) -> it SURFACES in :stale (and would in :health). A mute can't hide death.
  [
    ent({
      entity_id: 'binary_sensor.plant_dead_online',
      name: 'Plant Dead Online',
      area: 'Living Room',
      domain: 'binary_sensor',
      device_class: 'connectivity',
      platform: 'diy',
      context: {
        text: 'deep-sleep sensor; off between wakes is normal',
        normal_states: ['off'],
        max_silence_h: 24,
      },
    }),
    'off',
    { lr: ago(48) },
  ],
  // Healthy polling sensor: steady value (ancient last_changed) but STILL REPORTING
  // (fresh last_reported) -> NOT stale. Proves liveness is orthogonal to value-stability.
  [
    ent({
      entity_id: 'sensor.temp_live',
      name: 'Temp Live',
      device_class: 'temperature',
      unit: '\u00b0C',
      platform: 'zigbee',
    }),
    '21',
    { lc: '2026-01-01T00:00:00Z', lr: ago(0.1) },
  ],
  // Dead polling sensor: a continuous class gone silent (last_reported 30h > :silent_h 24h)
  // -> surfaces in :stale.
  [
    ent({
      entity_id: 'sensor.temp_dead',
      name: 'Temp Dead',
      device_class: 'temperature',
      unit: '\u00b0C',
      platform: 'zigbee',
    }),
    '21',
    { lr: ago(30) },
  ],
  // Silent BATTERY sensor: device_class=battery is slow-cadence by nature (reports every
  // few hours--days), so it's EXCLUDED from :stale even when long-silent. Locks the
  // scoping decision that device_class is necessary-but-not-sufficient.
  [
    ent({
      entity_id: 'sensor.batt_silent',
      name: 'Batt Silent',
      device_class: 'battery',
      unit: '%',
      platform: 'zigbee',
    }),
    '80',
    { lr: ago(50) },
  ],
  // Frozen actuator: a sleeping integration holds 'open' without going unavailable
  // (the Tesla frunk case). last_reported 96h -> dropped from :active by the frozen guard.
  [
    ent({
      entity_id: 'cover.frozen_trunk',
      name: 'Frozen Trunk',
      domain: 'cover',
      platform: 'tesla_fleet',
    }),
    'open',
    { lr: ago(96) },
  ],
  // Genuinely-on push device: a light on for 6h only writes on change, so last_reported
  // is 6h old while truly on -> KEPT in :active (loose 48h guard doesn't drop it).
  [
    ent({ entity_id: 'light.live_lamp', name: 'Live Lamp', domain: 'light', platform: 'hue' }),
    'on',
    { lr: ago(6) },
  ],
  // Control: UNANNOTATED offline device MUST still surface (real outage).
  [
    ent({ entity_id: 'sensor.probe_orphan', name: 'Probe Orphan', platform: 'diy' }),
    'unavailable',
    { lc: '2026-05-20T00:00:00Z' },
  ],
  // Advisory text but NO normal_states: surfaces, carrying its note.
  [
    ent({
      entity_id: 'sensor.gateway_flaky',
      name: 'Gateway Flaky',
      platform: 'diy',
      context: { text: 'known flaky firmware' },
    }),
    'unavailable',
    { lc: '2026-05-20T00:00:00Z' },
  ],
]

function db() {
  const d = openDb(':memory:')
  const states = new Map<string, LiveState>(
    FIXTURE.map(([e, s, opts]) => [e.entity_id, st(s, opts)]),
  )
  materialize(
    d,
    FIXTURE.map(([e]) => e),
    states,
    EMPTY_POLICY,
  )
  return d
}
function run(alias: string, userParams: Record<string, string> = {}) {
  const { sql } = resolveSqlSource(`:${alias}`)
  return runView(db(), sql, bindParams(sql, userParams))
}

describe('consumables view', () => {
  const rows = () =>
    run('consumables') as Array<{ entity_id: string; kind: string; state_num: number | null }>

  it('de-conflates the battery lie into refill / replace / battery', () => {
    const byKind: Record<string, string[]> = {}
    for (const r of rows()) {
      if (!byKind[r.kind]) byKind[r.kind] = []
      byKind[r.kind]?.push(r.entity_id)
    }
    expect(byKind.refill).toEqual(['sensor.purifier_a_water_level'])
    expect(new Set(byKind.replace)).toEqual(
      new Set([
        'sensor.purifier_a_filter_life',
        'sensor.purifier_a_wick_life',
        'sensor.purifier_b_filter_life',
        'sensor.hvac_filter_remaining',
        'sensor.hvac_humidifier_remaining',
        'sensor.printer_black_toner_remaining',
      ]),
    )
    expect(new Set(byKind.battery)).toEqual(
      new Set([
        'sensor.dimmer_a_battery',
        'sensor.doorbell_battery',
        'sensor.camera_a_battery',
        'sensor.plant_probe_battery_level',
        'sensor.batt_silent', // a real battery: inventory lists it (silence is :stale's concern, not here)
      ]),
    )
  })

  it('excludes EV SOC and charge-limit entirely', () => {
    const ids = rows().map((r) => r.entity_id)
    expect(ids).not.toContain('sensor.car_a_battery_level')
    expect(ids).not.toContain('number.car_a_charge_limit')
  })

  it('orders most-depleted first within a kind, nulls (unavailable) last', () => {
    const battery = rows().filter((r) => r.kind === 'battery')
    expect(battery.map((r) => r.entity_id)).toEqual([
      'sensor.dimmer_a_battery', // 1
      'sensor.batt_silent', // 80
      'sensor.plant_probe_battery_level', // 92
      'sensor.doorbell_battery', // 95
      'sensor.camera_a_battery', // unknown -> null, last
    ])
  })
})

describe('energy view', () => {
  it('lists only Emporia power circuits, biggest first, suffix stripped', () => {
    const rows = run('energy') as Array<{ entity_id: string; circuit: string; watts: number }>
    expect(rows.map((r) => r.circuit)).toEqual(['Panel Main', 'Compressor', 'Blower', 'Appliance'])
    expect(rows[0]?.watts).toBe(5513)
  })

  it('excludes kWh energy sensors and non-Emporia power sensors', () => {
    const ids = (run('energy') as Array<{ entity_id: string }>).map((r) => r.entity_id)
    expect(ids).not.toContain('sensor.compressor_energy_today')
    expect(ids).not.toContain('sensor.misc_power')
  })

  it('respects the :min watt floor', () => {
    const rows = run('energy', { min: '50' }) as Array<{ circuit: string }>
    expect(rows.map((r) => r.circuit)).toEqual(['Panel Main', 'Compressor', 'Blower']) // 5W dropped
  })
})

describe('comfort view', () => {
  const rows = () =>
    run('comfort') as Array<{ entity_id: string; target: string; drift: number | null }>

  it('computes drift for both single-setpoint and range zones, biggest first', () => {
    const r = rows()
    // zone_b single setpoint 23.1 vs 21.6 -> +1.5; zone_a in-band -> 0.
    expect(r[0]?.entity_id).toBe('climate.zone_b')
    expect(r[0]?.drift).toBe(1.5)
    const a = r.find((x) => x.entity_id === 'climate.zone_a')
    expect(a?.drift).toBe(0)
    expect(a?.target).toBe('21.1-23.9')
  })

  it('nulls drift for off/idle zones and excludes no-current + vehicle climate', () => {
    const r = rows()
    expect(r.find((x) => x.entity_id === 'climate.zone_c')?.drift).toBeNull()
    const ids = r.map((x) => x.entity_id)
    expect(ids).not.toContain('climate.structure') // no current_temperature
    expect(ids).not.toContain('climate.car_a_climate') // tesla
  })
})

describe('air view', () => {
  it('groups by metric and sinks unavailable readings within a metric', () => {
    const rows = run('air') as Array<{
      entity_id: string
      metric: string
      state_num: number | null
    }>
    const byMetric: Record<string, string[]> = {}
    for (const r of rows) {
      if (!byMetric[r.metric]) byMetric[r.metric] = []
      byMetric[r.metric]?.push(r.entity_id)
    }
    expect(new Set(Object.keys(byMetric))).toEqual(new Set(['pm2.5', 'pm10', 'voc', 'aqi']))
    // pm2.5: live (0) before unavailable (null) within the metric.
    expect(byMetric['pm2.5']).toEqual(['sensor.purifier_a_pm_2_5', 'sensor.purifier_b_pm_2_5'])
  })
})

describe('grounds view', () => {
  it('floats a running zone / problem plant above the idle inventory', () => {
    const rows = run('grounds') as Array<{ entity_id: string; kind: string; state: string }>
    expect(rows[0]?.entity_id).toBe('switch.zone_2') // the 'on' zone
    const kinds = new Set(rows.map((r) => r.kind))
    expect(kinds).toEqual(new Set(['zone', 'rain_delay', 'rain_sensor', 'plant']))
  })
})

describe('fleet view', () => {
  it('shows the awake car and suppresses the asleep car (awake-gate)', () => {
    const ids = (run('fleet') as Array<{ entity_id: string }>).map((r) => r.entity_id)
    expect(ids).toContain('sensor.car_a_battery_level') // awake
    expect(ids).toContain('sensor.car_a_battery_range')
    expect(ids).toContain('lock.car_a_lock')
    expect(ids).not.toContain('sensor.car_b_battery_range') // asleep -> unavailable -> suppressed
    expect(ids).not.toContain('number.car_a_charge_limit') // not a fleet metric
  })
})

describe('context muting (maintenance + stale + health)', () => {
  const maint = () =>
    run('maintenance') as Array<{ entity_id: string; issue: string; context: string | null }>
  const health = () => run('health') as Array<{ entity_id: string; context: string | null }>

  it('drops entities whose live state is declared normal (maintenance offline)', () => {
    const ids = maint().map((r) => r.entity_id)
    expect(ids).not.toContain('light.lamp_switched_circuit') // unavailable but normal
    expect(ids).not.toContain('sensor.printer_a_ink_level') // unavailable in normal_states
    expect(ids).toContain('sensor.probe_orphan') // unannotated -> real outage surfaces
  })

  it('drops a declared-normal connectivity sensor from :health while alive (deep-sleep case)', () => {
    const ids = health().map((r) => r.entity_id)
    expect(ids).not.toContain('binary_sensor.plant_a_online') // off + reporting fresh -> muted
    expect(ids).toContain('binary_sensor.camera_a_online') // unannotated off -> real outage
  })

  it('attaches context text to surfaced rows; advisory-only text never mutes', () => {
    const row = maint().find((r) => r.entity_id === 'sensor.gateway_flaky')
    expect(row).toBeDefined() // text-only, no normal_states -> NOT muted
    expect(row?.context).toBe('known flaky firmware')
    expect(maint().find((r) => r.entity_id === 'sensor.probe_orphan')?.context).toBeNull()
  })

  it('does not flag battery-mistagged consumables as low_battery (consumables owns them)', () => {
    const lowBatt = maint()
      .filter((r) => r.issue === 'low_battery')
      .map((r) => r.entity_id)
    expect(lowBatt).not.toContain('sensor.purifier_a_water_level') // 0% tank, not a dead battery
    expect(lowBatt).toContain('sensor.dimmer_a_battery') // real low battery still fires
  })
})

describe('liveness: stale rebuild + active guard + muted + alive-aware death', () => {
  const stale = () => run('stale') as Array<{ entity_id: string; silent_h: number }>
  const active = () => run('active') as Array<{ entity_id: string }>
  const muted = () => run('muted') as Array<{ entity_id: string; silent_h: number; why: string }>
  const health = () => run('health') as Array<{ entity_id: string }>

  it(':stale surfaces a SILENT streaming sensor but not a steady-but-reporting one', () => {
    const ids = stale().map((r) => r.entity_id)
    expect(ids).toContain('sensor.temp_dead') // silent 30h > 24h -> dead
    expect(ids).not.toContain('sensor.temp_live') // ancient last_changed but fresh last_reported
  })

  it(':stale excludes non-streaming classes (battery/connectivity) + event-driven entities', () => {
    const ids = stale().map((r) => r.entity_id)
    expect(ids).not.toContain('sensor.batt_silent') // battery: slow-cadence, excluded though silent 50h
    expect(ids).not.toContain('binary_sensor.plant_dead_online') // connectivity: change-driven, excluded
    expect(ids).not.toContain('sensor.probe_orphan') // no streaming device_class
    expect(ids).not.toContain('sensor.printer_a_ink_level')
  })

  it("ALIVE-AWARE mute can't hide death: a silent deep-sleeper surfaces in :health", () => {
    // connectivity isn't a :stale class, so the deep-sleeper's death shows where it belongs:
    // :health (state='off' + state_normal flipped to 0 by the broken alive-aware mute).
    const ids = health().map((r) => r.entity_id)
    expect(ids).toContain('binary_sensor.plant_dead_online') // silent 48h > 24h window -> surfaces
    expect(ids).not.toContain('binary_sensor.plant_a_online') // reported 8h ago < 24h -> still muted
  })

  it(':active drops an egregiously-frozen actuator but keeps a genuinely-on push device', () => {
    const ids = active().map((r) => r.entity_id)
    expect(ids).not.toContain('cover.frozen_trunk') // last_reported 96h -> frozen, not live
    expect(ids).toContain('light.live_lamp') // on, reported 6h ago -> within loose 48h guard
  })

  it(':muted lists what state_normal suppresses, with why + silence; dead ones drop out', () => {
    const m = muted()
    const ids = m.map((r) => r.entity_id)
    expect(ids).toContain('binary_sensor.plant_a_online') // alive-muted -> in the morgue
    expect(ids).toContain('light.lamp_switched_circuit') // blind-muted -> in the morgue
    expect(ids).not.toContain('binary_sensor.plant_dead_online') // mute broke -> NOT muted
    expect(m.find((r) => r.entity_id === 'binary_sensor.plant_a_online')?.why).toContain(
      'deep-sleep',
    )
  })

  it('invariant: an entity is never simultaneously :muted and surfaced by an attention view', () => {
    const mutedIds = new Set(muted().map((r) => r.entity_id))
    const staleIds = new Set(stale().map((r) => r.entity_id))
    const healthIds = new Set(health().map((r) => r.entity_id))
    // muted = trusted-normal; surfaced = a live problem. The sets must be disjoint.
    expect([...mutedIds].filter((id) => staleIds.has(id) || healthIds.has(id))).toEqual([])
    // the dead deep-sleeper left the morgue (mute broke) and surfaced in exactly :health
    expect(mutedIds.has('binary_sensor.plant_dead_online')).toBe(false)
    expect(healthIds.has('binary_sensor.plant_dead_online')).toBe(true)
  })
})

describe('health view', () => {
  it('lists only genuinely-offline devices, longest-offline first, tesla excluded', () => {
    const rows = run('health') as Array<{ entity_id: string }>
    expect(rows.map((r) => r.entity_id)).toEqual([
      'binary_sensor.camera_a_online', // 02:00, longest offline
      'binary_sensor.probe_a_online', // 09:00
      'binary_sensor.plant_dead_online', // 12:00 -- alive-aware mute broke (silent 48h), surfaces
    ])
    const ids = rows.map((r) => r.entity_id)
    expect(ids).not.toContain('binary_sensor.purifier_a_online') // online
    expect(ids).not.toContain('binary_sensor.car_a_status') // tesla
    expect(ids).not.toContain('binary_sensor.plant_a_online') // alive deep-sleeper -> muted
  })
})
