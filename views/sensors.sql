-- sensors: current numeric readings for a given device_class, highest first.
-- Generic readout lens, e.g. --param class=temperature|battery|humidity|power.
-- @param class=battery
SELECT entity_id, name, area, state, state_num, unit
FROM entities
WHERE exposed = 1
  AND device_class = :class
  AND state_num IS NOT NULL
ORDER BY state_num DESC;
