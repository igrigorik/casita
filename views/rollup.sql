-- rollup: per-area census + device breakdown. `entities` is every exposed entity;
-- `physical` counts real devices (excludes scenes/events/automations/helpers whose
-- state isn't house state). on/offline track real device state (offline = the
-- corrected maintenance definition). Pattern: GROUP BY + conditional aggregation.
SELECT
  COALESCE(area, '(unassigned)') AS area,
  COUNT(*) AS entities,
  SUM(CASE WHEN domain NOT IN ('scene', 'event', 'automation', 'script', 'update', 'button',
                               'input_boolean', 'input_select', 'input_datetime', 'input_number',
                               'zone', 'sun', 'weather') THEN 1 ELSE 0 END) AS physical,
  SUM(CASE WHEN state = 'on' THEN 1 ELSE 0 END) AS on_count,
  SUM(CASE WHEN state = 'unavailable' AND device_class IS NOT 'timestamp' THEN 1 ELSE 0 END) AS offline_count
FROM entities
WHERE exposed = 1
GROUP BY area
ORDER BY entities DESC;
