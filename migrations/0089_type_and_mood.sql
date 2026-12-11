-- Migration number: 0089
--
-- Descriptors (0088) become two lists, Type and Mood (11 Dec): what kind of
-- record it is ("concept album", "storytelling", "debut") and how it feels
-- ("melancholic", "dreamy", "nocturnal"). One table still, each name in one
-- of the two; the starting words that are feelings move to mood, with any
-- albums already carrying them.

ALTER TABLE descriptor ADD COLUMN facet TEXT NOT NULL DEFAULT 'type' CHECK (facet IN ('type', 'mood'));

UPDATE descriptor SET facet = 'mood' WHERE name IN (
    'introspective', 'existential', 'spiritual', 'melancholic', 'bittersweet', 'nostalgic',
    'romantic', 'heartbreak', 'uplifting', 'playful', 'humorous', 'dark', 'aggressive',
    'energetic', 'anthemic', 'atmospheric', 'dreamy', 'epic', 'nocturnal', 'summer',
    'winter', 'party', 'late-night'
);

-- A few more feelings to pick from.
INSERT INTO descriptor (id, name, facet) VALUES
    (lower(hex(randomblob(16))), 'calm', 'mood'),
    (lower(hex(randomblob(16))), 'hopeful', 'mood'),
    (lower(hex(randomblob(16))), 'sad', 'mood'),
    (lower(hex(randomblob(16))), 'joyful', 'mood'),
    (lower(hex(randomblob(16))), 'angry', 'mood'),
    (lower(hex(randomblob(16))), 'tense', 'mood'),
    (lower(hex(randomblob(16))), 'sensual', 'mood'),
    (lower(hex(randomblob(16))), 'warm', 'mood'),
    (lower(hex(randomblob(16))), 'cold', 'mood'),
    (lower(hex(randomblob(16))), 'triumphant', 'mood'),
    (lower(hex(randomblob(16))), 'rock opera', 'type'),
    (lower(hex(randomblob(16))), 'mixtape-style', 'type'),
    (lower(hex(randomblob(16))), 'posthumous', 'type'),
    (lower(hex(randomblob(16))), 'collaborative', 'type')
ON CONFLICT (name) DO NOTHING;

CREATE INDEX descriptor_facet ON descriptor (facet, name);
