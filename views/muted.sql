-- muted: the audit hatch -- what the attention lenses are CURRENTLY suppressing via
-- context.normal_states (state_normal=1), so a hidden signal is always inspectable on
-- demand. "Noise dies at the data layer, but you can walk the morgue." `silent_h` is how
-- long since each muted entity last reported: a large value on an ALIVE-AWARE mute
-- (context max_silence_h) is one about to flip and surface; a large value on a BLIND mute
-- (no max_silence_h, e.g. a printer that's simply off) is expected. `why` is the context
-- note. Truth surfaces (find/state/raw view) never mute -- this is the deliberate
-- suppression set, not a second source of truth.
SELECT
  entity_id,
  name,
  area,
  state,
  CAST((julianday('now') - julianday(last_reported)) * 24 AS INT) AS silent_h,
  context ->> '$.text' AS why
FROM entities
WHERE exposed = 1
  AND state_normal = 1
ORDER BY silent_h DESC;
