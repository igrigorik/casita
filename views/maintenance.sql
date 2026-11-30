-- maintenance: HA's "things needing attention" lens; skips states a device declares normal.
-- Low battery, genuinely-offline devices, and pending updates -- one row each
-- with a typed `issue` so the agent can triage. Pattern: CASE + multi-OR filter.
--
-- "offline" = state 'unavailable' (the integration cannot reach the device), NOT
-- 'unknown' (which usually means "no value yet" -- scenes, diagnostics, next-event
-- sensors -- and is benign). 'timestamp' sensors (e.g. *_holding_until, ETA) are
-- 'unavailable' BY DESIGN when idle, so they are excluded. A genuinely frozen
-- entity is the job of the :stale view (last_changed age), not this one.
--
-- context: per-entity annotation (context.yaml -> entities.context). normal_states
-- lists states that are NORMAL (non-alerting) for that entity (a smart bulb on a
-- switched circuit: 'unavailable' = switch off, not a fault). Membership is
-- precomputed into the state_normal bool at write time, so this lens just filters
-- `NOT state_normal` -- no json_each here. `text` rides along on whatever DOES
-- surface, to ground the agent.
-- @param bat=20
SELECT
  entity_id,
  name,
  area,
  state,
  unit,
  context ->> '$.text' AS context,
  CASE
    WHEN device_class = 'battery' AND state_num < :bat              THEN 'low_battery'
    WHEN state = 'unavailable' AND device_class IS NOT 'timestamp'  THEN 'offline'
    WHEN domain = 'update' AND state = 'on'                         THEN 'update_available'
  END AS issue
FROM entities
WHERE exposed = 1
  -- A state the entity declares NORMAL is not an issue (state_normal precomputed
  -- from context.normal_states; see isNormalState). Same bool the :stale/:health lenses use.
  AND NOT state_normal
  AND (
       -- low_battery EXCLUDES consumables the :consumables lens owns (some integrations
       -- mis-tag water tanks / filters / wicks as device_class=battery; 0% = REFILL, not
       -- a dead battery). filter_remaining/humidifier_remaining/toner carry no
       -- device_class, so they never reach this branch. tesla_fleet is excluded too: a
       -- car's state-of-charge is not a maintenance battery (the :fleet lens owns it).
       (device_class = 'battery' AND state_num < :bat
          AND platform IS NOT 'tesla_fleet'
          AND entity_id NOT LIKE '%water_level%'
          AND entity_id NOT LIKE '%filter_life%'
          AND entity_id NOT LIKE '%wick_life%')
    OR (state = 'unavailable' AND device_class IS NOT 'timestamp')
    OR (domain = 'update' AND state = 'on')
  )
ORDER BY issue, area, name;
