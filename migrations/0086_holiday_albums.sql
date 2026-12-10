-- Migration number: 0086
--
-- Holiday albums (10 Dec, John Lindahl's "Holiday"): a kind of album shown
-- and shelved as its own type. release_group.type's CHECK cannot gain a
-- value without rebuilding the table, and dropping it would cascade-delete
-- every album's series rows; so a holiday album keeps type 'album' and is
-- listed here. Every read of an album's type through SUMMARY_COLUMNS
-- (catalogue.ts) reports it as 'holiday'.

CREATE TABLE album_holiday (
    release_group_id  TEXT PRIMARY KEY NOT NULL REFERENCES release_group (id) ON DELETE CASCADE,
    created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

-- A change of type changes what kept pages show (0052).
CREATE TRIGGER library_version_album_holiday_insert AFTER INSERT ON album_holiday
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;

CREATE TRIGGER library_version_album_holiday_delete AFTER DELETE ON album_holiday
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;
