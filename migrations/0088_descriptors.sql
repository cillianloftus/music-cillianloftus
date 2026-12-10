-- Migration number: 0088
--
-- Descriptors (ARCHITECTURE.md "As built: descriptors"): what an album is
-- like rather than what it is, set by hand: "concept album", "melancholic",
-- "introspective". Like genres, a list of names and the albums carrying
-- them; unlike genres, no tree, no sources, nothing derived.

CREATE TABLE descriptor (
    id          TEXT PRIMARY KEY NOT NULL,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (name <> ''),
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE album_descriptor (
    release_group_id  TEXT NOT NULL REFERENCES release_group (id) ON DELETE CASCADE,
    descriptor_id     TEXT NOT NULL REFERENCES descriptor (id) ON DELETE CASCADE,
    created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (release_group_id, descriptor_id)
) STRICT;

CREATE INDEX album_descriptor_by_descriptor ON album_descriptor (descriptor_id);

-- A change moves kept pages (0052).
CREATE TRIGGER library_version_album_descriptor_insert AFTER INSERT ON album_descriptor
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;

CREATE TRIGGER library_version_album_descriptor_delete AFTER DELETE ON album_descriptor
BEGIN
    INSERT INTO app_setting (key, value) VALUES ('library_version', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
END;

-- A starting vocabulary to pick from; any other name is added as it is first used.
INSERT INTO descriptor (id, name) VALUES
    (lower(hex(randomblob(16))), 'concept album'),
    (lower(hex(randomblob(16))), 'storytelling'),
    (lower(hex(randomblob(16))), 'autobiographical'),
    (lower(hex(randomblob(16))), 'introspective'),
    (lower(hex(randomblob(16))), 'conscious'),
    (lower(hex(randomblob(16))), 'political'),
    (lower(hex(randomblob(16))), 'existential'),
    (lower(hex(randomblob(16))), 'spiritual'),
    (lower(hex(randomblob(16))), 'melancholic'),
    (lower(hex(randomblob(16))), 'bittersweet'),
    (lower(hex(randomblob(16))), 'nostalgic'),
    (lower(hex(randomblob(16))), 'romantic'),
    (lower(hex(randomblob(16))), 'heartbreak'),
    (lower(hex(randomblob(16))), 'uplifting'),
    (lower(hex(randomblob(16))), 'playful'),
    (lower(hex(randomblob(16))), 'humorous'),
    (lower(hex(randomblob(16))), 'dark'),
    (lower(hex(randomblob(16))), 'aggressive'),
    (lower(hex(randomblob(16))), 'energetic'),
    (lower(hex(randomblob(16))), 'anthemic'),
    (lower(hex(randomblob(16))), 'atmospheric'),
    (lower(hex(randomblob(16))), 'dreamy'),
    (lower(hex(randomblob(16))), 'cinematic'),
    (lower(hex(randomblob(16))), 'epic'),
    (lower(hex(randomblob(16))), 'lush'),
    (lower(hex(randomblob(16))), 'sparse'),
    (lower(hex(randomblob(16))), 'minimalistic'),
    (lower(hex(randomblob(16))), 'dense'),
    (lower(hex(randomblob(16))), 'raw'),
    (lower(hex(randomblob(16))), 'eclectic'),
    (lower(hex(randomblob(16))), 'experimental'),
    (lower(hex(randomblob(16))), 'sample-heavy'),
    (lower(hex(randomblob(16))), 'orchestral'),
    (lower(hex(randomblob(16))), 'technical'),
    (lower(hex(randomblob(16))), 'catchy'),
    (lower(hex(randomblob(16))), 'nocturnal'),
    (lower(hex(randomblob(16))), 'summer'),
    (lower(hex(randomblob(16))), 'winter'),
    (lower(hex(randomblob(16))), 'party'),
    (lower(hex(randomblob(16))), 'debut');
