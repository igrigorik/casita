-- energy: live per-circuit power draw (Emporia Vue), biggest first.
--
-- The richest idle-anomaly seam in the house: every breaker circuit reports a
-- minutely watt average, so an unexpected load (pump stuck on, space heater left
-- running) shows here first. The verbose ' Power Minute Average' suffix is
-- stripped HERE -- the view owns display formatting; we deliberately did NOT
-- rename in HA (the registry names are the integration's, and stripping in SQL
-- avoids fighting reconnect re-pushes).
--
-- Context rows, not real loads: 'Vue' is the whole-panel total; 'Balance' is the
-- unmonitored remainder (mains minus measured circuits).
-- @param min=0
SELECT
  entity_id,
  REPLACE(name, ' Power Minute Average', '') AS circuit,
  area,
  state_num AS watts
FROM entities
WHERE exposed = 1
  AND platform = 'emporia_vue'
  AND entity_id LIKE '%power_minute_average%'
  AND state_num IS NOT NULL
  AND state_num >= :min
ORDER BY watts DESC;
