-- Migration number: 0091
--
-- Demos (11 Dec, Jon Bellion's): unreleased takes kept to have, not
-- singles. A kind of album shown and shelved as its own type, as holiday
-- albums are (0086): type 'album' underneath, listed here, reported as
-- 'demo' through SUMMARY_COLUMNS (catalogue.ts). A file import tagged
-- RELEASETYPE=demo lands here.

CREATE TABLE album_demo (
    release_group_id  TEXT PRIMARY KEY NOT NULL REFERENCES release_group (id) ON DELETE CASCADE,
    created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TRIGGER library_version_album_demo_insert AFTER INSERT ON album_demo
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;

CREATE TRIGGER library_version_album_demo_delete AFTER DELETE ON album_demo
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;
