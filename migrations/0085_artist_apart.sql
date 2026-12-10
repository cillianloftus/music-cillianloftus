-- Migration number: 0085
--
-- Artists set apart (ARCHITECTURE.md "As built: set apart"): a friend
-- whose music Cillian keeps and plays but will not score against anyone.
-- A set-apart artist is never offered for rating (queue, nudges, home
-- shelves), never placed beside others (Artists, Albums, genre and year
-- listings, Close to, today's picks), and their pages show no rating
-- controls. Their pages still open and their plays still count.

CREATE TABLE artist_apart (
    artist_id   TEXT PRIMARY KEY NOT NULL REFERENCES artist (id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

-- Setting someone apart changes what whole-library pages list: their caches
-- follow library_version (0052), so both directions move it.
CREATE TRIGGER library_version_artist_apart_insert AFTER INSERT ON artist_apart
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;

CREATE TRIGGER library_version_artist_apart_delete AFTER DELETE ON artist_apart
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;
