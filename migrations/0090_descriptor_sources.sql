-- Migration number: 0090
--
-- Type and Mood filled from sources (11 Dec): MusicBrainz tags and
-- Wikidata, on import, refresh and a nightly look. Added to, never
-- replacing: a name set by hand stays as it is, and one taken off by hand
-- is remembered, so no source puts it back.

ALTER TABLE album_descriptor ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'musicbrainz', 'wikidata'));

-- Names taken off an album by hand: no source adds them again.
CREATE TABLE album_descriptor_removed (
    release_group_id  TEXT NOT NULL REFERENCES release_group (id) ON DELETE CASCADE,
    descriptor_id     TEXT NOT NULL REFERENCES descriptor (id) ON DELETE CASCADE,
    removed_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (release_group_id, descriptor_id)
) STRICT;

-- When each album's sources were last looked at for Type and Mood.
CREATE TABLE album_descriptor_check (
    release_group_id  TEXT PRIMARY KEY NOT NULL REFERENCES release_group (id) ON DELETE CASCADE,
    checked_at        TEXT NOT NULL
) STRICT;
