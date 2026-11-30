-- consumables: things that get used up and need refill / replace / swap.
--
-- De-conflates the device_class='battery' lie. HA (via some integrations) tags
-- humidifier water tanks, air-purifier/HVAC filters, and humidifier wicks as
-- 'battery' purely because they report 0-100% -- but a 0% *water tank* means
-- REFILL, a low *filter* means REPLACE, and a low *AA* means SWAP. Bucketing on
-- the (lying) device_class would surface "the bedroom battery is at 0%";
-- bucketing on entity_id pattern surfaces the truth. Fixing it here rather than
-- in HA is correct: there is no HA device_class for "consumable", so this lens is
-- the rightful owner of the concept (the battery tag also can't be cleared to
-- none via a registry override -- verified).
--
-- Tesla SOC + charge-limit are excluded: the car's charge is not a household
-- consumable (the fleet lens owns the cars). `kind` is the actionable verb;
-- rows are most-depleted-first within each kind so urgency reads top-down.
SELECT
  entity_id,
  name,
  area,
  state,
  state_num,
  unit,
  CASE
    WHEN entity_id LIKE '%water_level%'                                      THEN 'refill'
    WHEN entity_id LIKE '%filter_life%'      OR entity_id LIKE '%wick_life%'
      OR entity_id LIKE '%filter_remaining%' OR entity_id LIKE '%humidifier_remaining%'
      OR entity_id LIKE '%toner%'                                            THEN 'replace'
    ELSE 'battery'
  END AS kind
FROM entities
WHERE exposed = 1
  AND domain = 'sensor'
  AND platform IS NOT 'tesla_fleet'          -- car SOC / charge-limit -> fleet lens
  AND (
       device_class = 'battery'
    OR entity_id LIKE '%filter_remaining%'    -- HVAC filter (carries no device_class)
    OR entity_id LIKE '%humidifier_remaining%'
    OR entity_id LIKE '%toner%'
  )
ORDER BY kind, state_num IS NULL, state_num;
