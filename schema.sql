-- Hourly share of attacks per country, as reported by Radar for that hour.
-- direction = 'target' (country being attacked) or 'origin' (country attacks come from).
-- Shares are percentages of all attacks in that hour, so they are comparable across hours
-- (unlike Radar's normalized timeseries, which are rescaled on every query).
CREATE TABLE IF NOT EXISTS country_hourly (
  hour      INTEGER NOT NULL,   -- unix seconds, start of the hour (UTC)
  layer     TEXT    NOT NULL,   -- 'layer7' | 'layer3'
  direction TEXT    NOT NULL,   -- 'target' | 'origin'
  country   TEXT    NOT NULL,   -- ISO 3166-1 alpha-2
  name      TEXT,
  share     REAL    NOT NULL,   -- % of attacks
  PRIMARY KEY (hour, layer, direction, country)
);
CREATE INDEX IF NOT EXISTS idx_country_lookup ON country_hourly (layer, direction, country, hour);

-- Hourly share per attack type (layer7: mitigation product, layer3: attack vector).
CREATE TABLE IF NOT EXISTS type_hourly (
  hour  INTEGER NOT NULL,
  layer TEXT    NOT NULL,
  type  TEXT    NOT NULL,
  share REAL    NOT NULL,
  PRIMARY KEY (hour, layer, type)
);

-- Latest raw responses we just display (e.g. the 24h timeseries).
CREATE TABLE IF NOT EXISTS cache (
  key     TEXT PRIMARY KEY,
  updated INTEGER NOT NULL,
  body    TEXT    NOT NULL
);

-- One row per collector run, for the status indicator and debugging.
CREATE TABLE IF NOT EXISTS runs (
  ts     INTEGER PRIMARY KEY,
  ok     INTEGER NOT NULL,
  detail TEXT
);
