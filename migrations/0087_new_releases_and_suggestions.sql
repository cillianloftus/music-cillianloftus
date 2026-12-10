-- Migration number: 0087
--
-- New music from artists in the library, and artists worth bringing in
-- (ARCHITECTURE.md "As built: new releases, artists to bring in").
--
-- new_release: a release on Spotify by an artist here that the library
-- does not hold, found by the nightly look (src/lib/new-releases.ts).
-- Imported or turned down, it stays, so it is not offered again.
CREATE TABLE new_release (
    spotify_id    TEXT PRIMARY KEY NOT NULL,
    artist_id     TEXT NOT NULL REFERENCES artist (id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('album', 'ep', 'single', 'compilation', 'live')),
    release_date  TEXT NOT NULL,
    total_tracks  INTEGER NOT NULL DEFAULT 0,
    art_url       TEXT,
    found_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    imported_at   TEXT,
    dismissed_at  TEXT
) STRICT;

CREATE INDEX new_release_waiting ON new_release (release_date) WHERE imported_at IS NULL AND dismissed_at IS NULL;

-- When each artist was last looked at, so the nightly look goes round them all.
CREATE TABLE artist_release_check (
    artist_id   TEXT PRIMARY KEY NOT NULL REFERENCES artist (id) ON DELETE CASCADE,
    checked_at  TEXT NOT NULL
) STRICT;

-- Artist suggestions turned down, by name key (normaliseName), so they stay down.
CREATE TABLE artist_suggestion_dismissed (
    name_key    TEXT PRIMARY KEY NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;
