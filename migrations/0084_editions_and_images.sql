-- Editions and pictures, 28 Nov 2026.
--
-- Your edition: the one you listen to (Music To Be Murdered By: Side B
-- rather than the 20-song original). The album page opens on it, Play and
-- Listen play it. Scores still come from the standard edition
-- (v_release_group_canonical), which this never changes. Null: the standard.
ALTER TABLE release_group ADD COLUMN listen_release_id TEXT REFERENCES release (id) ON DELETE SET NULL;

-- A release's pictures besides its front (release.art_key stays the front):
-- the back cover, booklet pages, the disc itself, the tray. From the Cover
-- Art Archive, which keeps them for many physical pressings, or added by
-- hand. Stored as the front is (art/release/<release>/<version>/<size>.jpg),
-- one version per picture.
CREATE TABLE release_image (
    id          TEXT PRIMARY KEY NOT NULL,
    release_id  TEXT NOT NULL REFERENCES release (id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('back', 'booklet', 'medium', 'tray', 'spine', 'other')),
    art_key     TEXT NOT NULL,
    -- Order within the release: back first, then booklet pages as the archive has them.
    position    INTEGER NOT NULL DEFAULT 0,
    source      TEXT NOT NULL CHECK (source IN ('coverartarchive', 'manual')),
    -- The archive's own id for the image, so a refresh never stores it twice.
    caa_id      TEXT,
    -- The archive's note on it ("Booklet page 2"), or yours.
    comment     TEXT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (release_id, caa_id)
) STRICT;

CREATE INDEX release_image_release ON release_image (release_id, position);
