// Numeric anomaly + trend math over HA recorder long-term statistics. Pure
// functions over hourly stat rows -- no HA, no I/O -- so the distribution and
// drift logic is unit-testable in isolation. The command layer (commands.ts)
// owns selection + fetching; this owns the arithmetic. We emit FACTS
// (distribution, deviation, deltas), never verdicts -- the "how many sigma
// matters" / "is this drift meaningful" judgment lives in the prompt layer.

/** One recorder statistics row (epoch-ms start/end). mean for measurement-type;
 *  sum is HA's reset-normalized cumulative for total-type (energy). */
export interface StatRow {
  start: number
  end: number
  min: number | null
  max: number | null
  mean: number | null
  sum: number | null
}

export interface Dist {
  mean: number
  p95: number
  sd: number
  min: number
  max: number
  n: number
}

export interface AnomalyStat {
  statistic_id: string
  unit: string | null
  n: number
  current: number | null
  all: Dist | null
  hour: Dist | null
  dev_all: number | null
  dev_hour: number | null
  no_baseline: boolean
}

export interface TrendStat {
  statistic_id: string
  unit: string | null
  kind: 'sum' | 'mean'
  prior: number | null
  recent: number | null
  delta: number | null
  delta_pct: number | null
  /** Share of the set's aggregate positive shift (attribution); filled by caller. */
  share: number | null
  no_baseline: boolean
}

// A baseline needs enough points to be meaningful; below this we refuse to
// fabricate a distribution and flag no_baseline instead.
const MIN_POINTS = 12

function dist(values: number[]): Dist | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (v.length === 0) return null
  const n = v.length
  const mean = v.reduce((s, x) => s + x, 0) / n
  const variance = v.reduce((s, x) => s + (x - mean) ** 2, 0) / n
  const sd = Math.sqrt(variance)
  // Nearest-rank-ish p95 on the sorted array (linear index, clamped).
  const p95 = v[Math.min(n - 1, Math.floor(0.95 * (n - 1)))] ?? v[n - 1] ?? mean
  return {
    mean: round(mean),
    p95: round(p95),
    sd: round(sd),
    min: v[0] ?? mean,
    max: v[n - 1] ?? mean,
    n,
  }
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000
}

function deviation(current: number | null, d: Dist | null): number | null {
  if (current === null || d === null || d.sd === 0) return null
  return round((current - d.mean) / d.sd)
}

/**
 * Point-anomaly summary: current vs both a flat baseline and a same-hour-of-day
 * baseline over the window. The hour-of-day baseline is the noise-killer for
 * anything with a daily rhythm (power, indoor temp) -- comparing 3pm against the
 * 24h average would flag every afternoon. `nowMs` selects which hour bucket to
 * compare against (defaults to the latest row's hour).
 */
export function summarizeAnomaly(
  statistic_id: string,
  unit: string | null,
  rows: StatRow[],
  nowMs?: number,
): AnomalyStat {
  const means = rows.map((r) => r.mean).filter((x): x is number => x !== null)
  if (means.length < MIN_POINTS) {
    return {
      statistic_id,
      unit,
      n: means.length,
      current: means.at(-1) ?? null,
      all: null,
      hour: null,
      dev_all: null,
      dev_hour: null,
      no_baseline: true,
    }
  }
  const current = means.at(-1) ?? null
  const refHour = new Date(nowMs ?? rows.at(-1)?.start ?? Date.now()).getUTCHours()
  const hourMeans = rows
    .filter((r) => r.mean !== null && new Date(r.start).getUTCHours() === refHour)
    .map((r) => r.mean as number)
  const all = dist(means)
  const hour = dist(hourMeans)
  return {
    statistic_id,
    unit,
    n: means.length,
    current,
    all,
    hour,
    dev_all: deviation(current, all),
    dev_hour: deviation(current, hour),
    no_baseline: false,
  }
}

/** Period consumption for a total-type (energy) window = reset-normalized
 *  cumulative span. HA's `sum` already accounts for meter resets. */
function sumSpan(rows: StatRow[]): number | null {
  const s = rows.map((r) => r.sum).filter((x): x is number => x !== null)
  if (s.length < 2) return null
  return round((s.at(-1) as number) - (s[0] as number))
}

function meanLevel(rows: StatRow[]): number | null {
  const m = rows.map((r) => r.mean).filter((x): x is number => x !== null)
  if (m.length < MIN_POINTS) return null
  return round(m.reduce((a, b) => a + b, 0) / m.length)
}

/**
 * Trend summary: recent window vs prior window. For total-type (energy) stats
 * the comparison is period CONSUMPTION (sum span); for measurement-type it's the
 * average LEVEL. `share` is left null here -- the caller fills it across the set
 * (a single entity has no share of a group shift). Don't mix an aggregate meter
 * with its own sub-circuits in one set: that double-counts the attribution.
 */
export function summarizeTrend(
  statistic_id: string,
  unit: string | null,
  kind: 'sum' | 'mean',
  recentRows: StatRow[],
  priorRows: StatRow[],
): TrendStat {
  const recent = kind === 'sum' ? sumSpan(recentRows) : meanLevel(recentRows)
  const prior = kind === 'sum' ? sumSpan(priorRows) : meanLevel(priorRows)
  const noBaseline = recent === null || prior === null
  const delta = noBaseline ? null : round(recent - prior)
  const delta_pct =
    noBaseline || prior === 0 ? null : round(((recent - prior) / Math.abs(prior)) * 100)
  return {
    statistic_id,
    unit,
    kind,
    prior,
    recent,
    delta,
    delta_pct,
    share: null,
    no_baseline: noBaseline,
  }
}

/**
 * Attribution: fill each stat's `share` = its delta as a fraction of the set's
 * total positive shift. Answers "who drove the increase?" Negative deltas (loads
 * that fell) get a negative share against the same denominator so the signs stay
 * interpretable. Returns the same array, sorted by |delta| desc.
 */
export function attributeShares(stats: TrendStat[]): TrendStat[] {
  const totalUp = stats.reduce((s, t) => s + (t.delta && t.delta > 0 ? t.delta : 0), 0)
  for (const t of stats) {
    t.share = t.delta === null || totalUp === 0 ? null : round((t.delta / totalUp) * 100)
  }
  return [...stats].sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0))
}
