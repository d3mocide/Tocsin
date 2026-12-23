-- One-off: rename stored channels from Tocsin's old frequency-order names (WX1 = 162.400 ... WX7 = 162.550)
-- to NOAA's official numbers (WX1 = 162.550). Run once, with sdr-rx stopped (`make db-renumber-channels`).
-- The marker row makes a second run fail instead of shuffling the names again.
BEGIN;

CREATE TABLE IF NOT EXISTS tocsin_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());
INSERT INTO tocsin_migrations (name) VALUES ('2026-12-nwr-official-channel-numbers');

CREATE TEMP TABLE wx_map (old TEXT PRIMARY KEY, new TEXT NOT NULL) ON COMMIT DROP;
INSERT INTO wx_map VALUES
    ('WX1', 'WX2'), ('WX2', 'WX4'), ('WX3', 'WX5'), ('WX4', 'WX3'), ('WX5', 'WX6'), ('WX6', 'WX7'), ('WX7', 'WX1');

-- A single UPDATE ... FROM rewrites each row once, so the overlapping old/new names cannot chain.
UPDATE health_samples t SET channel = m.new FROM wx_map m WHERE t.channel = m.old;
UPDATE transcripts t SET channel = m.new FROM wx_map m WHERE t.channel = m.old;
UPDATE dispatches t SET channel = m.new FROM wx_map m WHERE t.channel = m.old;

-- Alert sources keep the channel inside JSON; tag new names first so a renamed value is not renamed again.
UPDATE alerts SET sources = replace(
    replace(replace(replace(replace(replace(replace(replace(sources::text,
        '"channel": "WX1"', '"channel": "new:WX2"'),
        '"channel": "WX2"', '"channel": "new:WX4"'),
        '"channel": "WX3"', '"channel": "new:WX5"'),
        '"channel": "WX4"', '"channel": "new:WX3"'),
        '"channel": "WX5"', '"channel": "new:WX6"'),
        '"channel": "WX6"', '"channel": "new:WX7"'),
        '"channel": "WX7"', '"channel": "new:WX1"'),
    '"channel": "new:', '"channel": "')::jsonb
WHERE sources::text LIKE '%"channel": "WX%';

COMMIT;
