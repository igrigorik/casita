-- air: indoor + outdoor air-quality readings, grouped by metric, worst first.
--
-- `metric` normalizes the device_class zoo (pm25/pm10/pm1/voc) plus the unitless
-- an outdoor monitor's unitless AQI into one comparable label, so readings sort sensibly WITHIN a
-- metric (mixing ug/m3 with ppb and AQI in a single sort would be meaningless).
-- 'unavailable' purifiers (offline) sink to the bottom of their metric rather
-- than masquerading as clean air. A whole-house worst-PM2.5 rollup (a min_max
-- helper), if you have one, rides along as a single-number headline.
SELECT
  entity_id,
  name,
  area,
  state,
  state_num,
  unit,
  CASE
    WHEN device_class = 'pm25' THEN 'pm2.5'
    WHEN device_class = 'pm10' THEN 'pm10'
    WHEN device_class = 'pm1'  THEN 'pm1'
    WHEN device_class LIKE 'volatile_organic_compounds%' THEN 'voc'
    WHEN unit = 'aqi' THEN 'aqi'
  END AS metric
FROM entities
WHERE exposed = 1
  AND (
       device_class IN ('pm25', 'pm10', 'pm1')
    OR device_class LIKE 'volatile_organic_compounds%'
    OR unit = 'aqi'
  )
ORDER BY metric, state_num IS NULL, state_num DESC;
