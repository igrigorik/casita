-- grounds: irrigation + plant health, anything active/ailing first.
--
-- Combines Rain Bird (zone valves, rain-delay, rain sensor) with the Plant
-- integration's rollup. The sort floats anything that wants attention -- a zone
-- left 'on' (running/stuck) or a plant in 'problem' -- above the idle inventory.
-- Showing all idle zones is intentional for a state lens (it's the irrigation
-- map); the attention filtering is the prompt's job. `kind` types each row.
SELECT
  entity_id,
  name,
  area,
  state,
  unit,
  CASE
    WHEN domain = 'switch' AND platform = 'rainbird'                 THEN 'zone'
    WHEN entity_id LIKE '%rain_delay%' OR entity_id LIKE '%raindelay%' THEN 'rain_delay'
    WHEN entity_id LIKE '%rainsensor%'                              THEN 'rain_sensor'
    WHEN domain = 'plant'                                           THEN 'plant'
  END AS kind
FROM entities
WHERE exposed = 1
  AND (
       (platform = 'rainbird'
         AND (domain = 'switch' OR entity_id LIKE '%rain_delay%'
              OR entity_id LIKE '%raindelay%' OR entity_id LIKE '%rainsensor%'))
    OR domain = 'plant'
  )
ORDER BY CASE WHEN state IN ('on', 'problem') THEN 0 ELSE 1 END, kind, name;
