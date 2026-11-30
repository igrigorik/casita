-- active: entities currently doing something (on / playing / open / running / ...).
-- Restricted to ACTUATOR domains: an "on" automation is merely *enabled*, and a
-- presence binary_sensor reading "on" is a measurement, not a device doing work.
-- Pattern: state membership + domain allowlist.
--
-- Frozen-reading guard: a sleeping Tesla freezes its cover/lock at the last value
-- WITHOUT going unavailable, so a 4-day-old 'open' frunk would read as live here. Drop
-- entities whose last_reported is egregiously old (> :max_age_h). LOOSE by design:
-- push devices (a Hue light on for hours) only write on change, so a tight cutoff would
-- wrongly drop genuinely-on devices. last_reported NULL = don't guard (don't hide a
-- device just because HA omitted the field).
-- @param max_age_h=48
SELECT entity_id, name, area, domain, state, unit
FROM entities
WHERE exposed = 1
  AND state IN ('on', 'playing', 'open', 'running', 'cleaning', 'heat', 'cool', 'heat_cool')
  AND domain IN ('light', 'switch', 'media_player', 'fan', 'climate', 'cover', 'lock',
                 'vacuum', 'humidifier', 'siren')
  AND (last_reported IS NULL OR (julianday('now') - julianday(last_reported)) * 24 < :max_age_h)
ORDER BY domain, area, name;
