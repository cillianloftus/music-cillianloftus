-- The cache stamps (library-cache.ts, page-cache.ts) and gaps.ts ask for the
-- latest hand edit on every request; without an index that read every
-- override (316 rows on 12 Dec 2026, and growing). With it, one seek.
CREATE INDEX field_override_edited ON field_override (edited_at);
