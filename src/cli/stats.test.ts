import { describe, expect, it } from 'vitest'
import { attributeShares, type StatRow, summarizeAnomaly, summarizeTrend } from './stats.js'

const HOUR = 3600_000
// Build hourly mean rows starting at a fixed UTC midnight, one per hour.
const T0 = Date.UTC(2026, 5, 1, 0, 0, 0)
function meanRows(values: number[], startMs = T0): StatRow[] {
  return values.map((mean, i) => ({
    start: startMs + i * HOUR,
    end: startMs + (i + 1) * HOUR,
    min: mean,
    max: mean,
    mean,
    sum: null,
  }))
}
function sumRows(cumulative: number[], startMs = T0): StatRow[] {
  return cumulative.map((sum, i) => ({
    start: startMs + i * HOUR,
    end: startMs + (i + 1) * HOUR,
    min: null,
    max: null,
    mean: null,
    sum,
  }))
}

describe('summarizeAnomaly', () => {
  it('flags no_baseline below the minimum point count', () => {
    const r = summarizeAnomaly('sensor.x', 'W', meanRows([1, 2, 3]))
    expect(r.no_baseline).toBe(true)
    expect(r.all).toBeNull()
    expect(r.current).toBe(3) // still reports the latest reading
  })

  it('computes flat + hour-of-day baselines; an off-hour value is sharper vs its hour', () => {
    // 7 days of diurnal power: night ~100W, daytime ~450W, shoulders ~250W. The
    // last reading lands at hour 23 (a night hour, normally ~100) but spikes to
    // 400 -- plausible vs the all-day range (peak 450) yet a big anomaly for 11pm.
    const vals: number[] = []
    for (let i = 0; i < 168; i++) {
      const h = i % 24
      vals.push(h >= 9 && h <= 17 ? 450 : h <= 5 || h >= 22 ? 100 : 250)
    }
    vals[167] = 400 // last row -> hour-of-day 23
    const r = summarizeAnomaly('sensor.power', 'W', meanRows(vals))
    expect(r.no_baseline).toBe(false)
    expect(r.current).toBe(400)
    expect(r.all?.n).toBe(168)
    expect(r.hour?.n).toBe(7) // one hour-23 sample per day
    // The spike is sharply anomalous for its hour but only mild vs the flat mean.
    expect(Math.abs(r.dev_hour ?? 0)).toBeGreaterThan(2)
    expect(Math.abs(r.dev_all ?? 0)).toBeLessThan(1.5)
    expect(Math.abs(r.dev_hour ?? 0)).toBeGreaterThan(Math.abs(r.dev_all ?? 0))
  })

  it('returns null deviation when the baseline has zero variance', () => {
    const r = summarizeAnomaly('sensor.flat', 'W', meanRows(new Array(24).fill(50)))
    expect(r.dev_all).toBeNull() // sd == 0 -> no meaningful z-score
  })
})

describe('summarizeTrend', () => {
  it('sum kind: period consumption via reset-normalized cumulative span', () => {
    // prior week cumulative 100->115 (15 kWh); recent 115->137 (22 kWh).
    const prior = sumRows([100, 105, 110, 115])
    const recent = sumRows([115, 122, 130, 137])
    const t = summarizeTrend('sensor.dryer_energy', 'kWh', 'sum', recent, prior)
    expect(t.prior).toBe(15)
    expect(t.recent).toBe(22)
    expect(t.delta).toBe(7)
    expect(t.delta_pct).toBeCloseTo(46.667, 1)
  })

  it('mean kind: average level shift', () => {
    const prior = meanRows(new Array(24).fill(1000))
    const recent = meanRows(new Array(24).fill(1200))
    const t = summarizeTrend('sensor.circuit_power', 'W', 'mean', recent, prior)
    expect(t.prior).toBe(1000)
    expect(t.recent).toBe(1200)
    expect(t.delta).toBe(200)
    expect(t.delta_pct).toBe(20)
  })

  it('flags no_baseline when a window lacks data', () => {
    const t = summarizeTrend('sensor.x', 'kWh', 'sum', sumRows([5]), sumRows([1, 2]))
    expect(t.no_baseline).toBe(true)
    expect(t.delta).toBeNull()
  })
})

describe('attributeShares', () => {
  it('apportions each delta against the total positive shift, biggest first', () => {
    const stats = [
      summarizeTrend('sensor.dryer', 'kWh', 'sum', sumRows([0, 7.2]), sumRows([0, 0])),
      summarizeTrend('sensor.washer', 'kWh', 'sum', sumRows([0, 1.6]), sumRows([0, 0])),
      summarizeTrend('sensor.lights', 'kWh', 'sum', sumRows([0, 0.2]), sumRows([0, 0])),
    ]
    const ranked = attributeShares(stats)
    expect(ranked[0]?.statistic_id).toBe('sensor.dryer') // biggest mover first
    // dryer 7.2 of 9.0 total up -> 80%
    expect(ranked[0]?.share).toBeCloseTo(80, 0)
    expect(ranked[1]?.statistic_id).toBe('sensor.washer')
  })
})
