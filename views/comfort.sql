-- comfort: every climate zone's current temp vs its setpoint, with signed drift.
--
-- Climate entities carry two setpoint shapes: a single `temperature` (simple
-- thermostats) OR a `target_temp_low`/`target_temp_high` band (zoned HVAC in
-- heat_cool). `drift` normalizes both to one fact: how far current sits OUTSIDE
-- the target -- 0 when comfortable, negative when too cold (below setpoint/band),
-- positive when too warm. The salience threshold ("how much drift matters") is
-- the prompt's job, not the view's -- this only reports the number.
--
-- Tesla car climate is excluded (the fleet lens owns vehicles, not the house),
-- as are entities with no current reading (Nest structure-level rollups). `drift`
-- is NULL unless the zone is actively conditioning: an OFF/fan_only zone isn't
-- chasing a setpoint, so its idle target would otherwise generate phantom drift
-- (an off heater reading its idle max would otherwise top the list -- pure noise).
-- `mode` is the HA state (heat_cool / heat / cool / off / fan_only).
SELECT
  entity_id,
  name,
  area,
  state AS mode,
  json_extract(attrs, '$.current_temperature') AS current,
  COALESCE(
    CAST(json_extract(attrs, '$.temperature') AS TEXT),
    json_extract(attrs, '$.target_temp_low') || '-' || json_extract(attrs, '$.target_temp_high')
  ) AS target,
  json_extract(attrs, '$.current_humidity') AS humidity,
  CASE
    WHEN state IN ('off', 'fan_only', 'unknown', 'unavailable') THEN NULL
    WHEN json_extract(attrs, '$.temperature') IS NOT NULL
      THEN round(json_extract(attrs, '$.current_temperature') - json_extract(attrs, '$.temperature'), 1)
    WHEN json_extract(attrs, '$.target_temp_low') IS NOT NULL
     AND json_extract(attrs, '$.target_temp_high') IS NOT NULL THEN
      CASE
        WHEN json_extract(attrs, '$.current_temperature') < json_extract(attrs, '$.target_temp_low')
          THEN round(json_extract(attrs, '$.current_temperature') - json_extract(attrs, '$.target_temp_low'), 1)
        WHEN json_extract(attrs, '$.current_temperature') > json_extract(attrs, '$.target_temp_high')
          THEN round(json_extract(attrs, '$.current_temperature') - json_extract(attrs, '$.target_temp_high'), 1)
        ELSE 0
      END
  END AS drift
FROM entities
WHERE exposed = 1
  AND domain = 'climate'
  AND platform IS NOT 'tesla_fleet'
  AND json_extract(attrs, '$.current_temperature') IS NOT NULL
ORDER BY abs(COALESCE(drift, 0)) DESC, area, name;
