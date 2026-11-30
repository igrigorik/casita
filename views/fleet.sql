-- fleet: vehicle status -- LIVE readings only (awake-gated).
--
-- Tesla entities go 'unknown'/'unavailable' when a car sleeps; an asleep car
-- would otherwise masquerade as a fistful of broken sensors (the classic Tesla
-- false-positive). Suppressing those states IS the awake gate: a sleeping car
-- simply contributes no rows. We surface a curated set of high-signal metrics
-- (charge, range, charging state, cabin temp, locks, cable) rather than all 64
-- Tesla entities. `casita find tesla` remains the full-detail escape hatch.
SELECT
  entity_id,
  name,
  state,
  unit
FROM entities
WHERE exposed = 1
  AND platform = 'tesla_fleet'
  AND state NOT IN ('unknown', 'unavailable', '')
  AND (
       entity_id LIKE '%battery_level'
    OR entity_id LIKE '%battery_range'
    OR entity_id LIKE '%_charging'
    OR entity_id LIKE '%charge_cable'
    OR entity_id LIKE '%inside_temperature'
    OR domain = 'lock'
  )
ORDER BY name;
