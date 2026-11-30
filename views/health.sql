-- health: devices reporting themselves OFFLINE via an explicit connectivity sensor.
--
-- Complements :maintenance (which catches state='unavailable'). Many devices ship
-- a dedicated *_online connectivity binary_sensor that flips 'off' when the
-- device drops its link (a camera losing Wi-Fi, a probe going dark) EVEN WHILE
-- the entity's own state still reports a stale value -- so this is a distinct,
-- earlier signal. Tesla charge-cable + car-status carry device_class=connectivity
-- but mean plug-state / sleep-state, not device health, so they're excluded (the
-- fleet lens owns the cars). Longest-offline first.
--
-- Like :maintenance/:stale, this skips states a device declares NORMAL via
-- state_normal (context.normal_states): a deep-sleep battery sensor whose *_online
-- reads 'off' between wake cycles is its resting state, not an outage. `text` rides
-- along on whatever DOES surface, to ground the agent.
SELECT
  entity_id,
  name,
  area,
  state,
  context ->> '$.text' AS context,
  last_changed
FROM entities
WHERE exposed = 1
  AND domain = 'binary_sensor'
  AND device_class = 'connectivity'
  AND state = 'off'
  AND platform IS NOT 'tesla_fleet'
  AND NOT state_normal
ORDER BY last_changed;
