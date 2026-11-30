-- stale: a device that SHOULD be streaming has gone SILENT (dead sensor / wedged integration).
-- Keyed on last_reported -- HA's liveness heartbeat, bumped on EVERY write even when the
-- value is unchanged -- NOT last_changed. A steady temperature that still reports every
-- minute is healthy, not stale; only silence means trouble. (Pre-last_reported, this view
-- keyed on last_changed and drowned in stable-but-alive + event-driven entities.)
--
-- Scoped to CONTINUOUSLY-STREAMING device_classes, where silence IMPLIES malfunction.
-- device_class is necessary but NOT sufficient: it says WHAT a sensor is, not how often
-- it reports. So this list is deliberately tight -- only classes that stream on a fast
-- clock (live power / environment / air quality). DELIBERATELY EXCLUDED, because they go
-- quiet for benign reasons and flooded this view in testing:
--   * battery            -- reports every few hours--days; silence is normal
--   * energy             -- cumulative totals (_last_month/_yesterday/_ytd) update slowly
--   * connectivity       -- CHANGE-driven (a stably-online sensor never re-reports)
--   * pressure/moisture  -- slow / change-driven on common hardware
-- tesla_fleet is excluded too: a sleeping car stops reporting (not dead -- the :fleet
-- view owns vehicles). Event-driven domains (scripts/scenes/helpers) never reach here.
--
-- state_normal still mutes here, ALIVE-AWARE: a deep-sleep sensor (context max_silence_h)
-- stays muted while waking on cadence; a dead one (silent past its window) flips
-- state_normal -> 0 and surfaces. Default :silent_h=24 clears normal slow cadences
-- (e.g. a ~12h deep-sleeper) while still catching a genuinely-stuck stream; tune per call.
-- @param silent_h=24
SELECT
  entity_id,
  name,
  area,
  domain,
  device_class,
  state,
  context ->> '$.text' AS context,
  ROUND((julianday('now') - julianday(last_reported)) * 24, 1) AS silent_h
FROM entities
WHERE exposed = 1
  AND NOT state_normal
  AND last_reported IS NOT NULL
  AND platform IS NOT 'tesla_fleet'
  AND domain IN ('sensor', 'binary_sensor')
  AND device_class IN (
    'temperature', 'humidity', 'power', 'pm25', 'pm10', 'pm1',
    'illuminance', 'carbon_dioxide', 'volatile_organic_compounds_parts'
  )
  AND (julianday('now') - julianday(last_reported)) * 24 > :silent_h
ORDER BY silent_h DESC;
