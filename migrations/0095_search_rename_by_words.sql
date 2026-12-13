-- Migration 0095: a rename reads a handful of search entries, not all of them.
--
-- The *_search_update triggers took the old entry out by entity_id, which
-- FTS5 cannot look up: every rename read the whole index (about 130,000
-- rows), and renaming an album's songs on the track sheet read millions.
-- Now the old title's words find the entry through the index and the id
-- picks it from those (as dropFromSearch in src/lib/merge.ts does). Only a
-- title with no words, or an entry out of step with its title, falls back
-- to the scan: the one-row guard, joined first (CROSS JOIN), runs the scan
-- only when the words found nothing. The triggers are 0093's otherwise.

DROP TRIGGER release_group_search_update;
DROP TRIGGER recording_search_update;
CREATE TRIGGER release_group_search_update AFTER UPDATE OF title ON release_group WHEN OLD.title IS NOT NEW.title
BEGIN
    -- Only when the old title's words do not find it (none, or the index out of step): the scan.
    DELETE FROM search_index WHERE rowid IN (
        SELECT s.rowid FROM (SELECT 1 WHERE NOT EXISTS (
            SELECT 1 FROM search_index WHERE search_index MATCH 'name : "' || replace(replace(replace(replace(replace(OLD.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '"', '""') || '"' AND kind = 'release_group' AND entity_id = OLD.id)) g
        CROSS JOIN search_index s WHERE s.kind = 'release_group' AND s.entity_id = OLD.id);
    DELETE FROM search_index WHERE rowid IN (
        SELECT rowid FROM search_index WHERE search_index MATCH 'name : "' || replace(replace(replace(replace(replace(OLD.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '"', '""') || '"' AND kind = 'release_group' AND entity_id = OLD.id);
    INSERT INTO search_index (name, kind, entity_id) VALUES (CASE WHEN replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '$', 's'), '.', ''), ',', ''), '-', ''), '/', ''), '\', ''), '!', ''), '&', ''), '*', ''), '+', ''), ':', ''), ';', ''), '?', ''), '@', ''), '#', ''), '(', ''), ')', ''), '[', ''), ']', ''), '"', ''), '“', ''), '”', ''), '_', ''), '~', ''), '…', ''), '–', ''), '—', ''), '·', ''), '|', ''), '%', ''), '^', ''), '=', ''), '<', ''), '>', ''), ' ', '') <> replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', '') THEN replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', '') || ' ' || replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '$', 's'), '.', ''), ',', ''), '-', ''), '/', ''), '\', ''), '!', ''), '&', ''), '*', ''), '+', ''), ':', ''), ';', ''), '?', ''), '@', ''), '#', ''), '(', ''), ')', ''), '[', ''), ']', ''), '"', ''), '“', ''), '”', ''), '_', ''), '~', ''), '…', ''), '–', ''), '—', ''), '·', ''), '|', ''), '%', ''), '^', ''), '=', ''), '<', ''), '>', ''), ' ', '') ELSE replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', '') END, 'release_group', NEW.id);
END;
CREATE TRIGGER recording_search_update AFTER UPDATE OF title ON recording WHEN OLD.title IS NOT NEW.title
BEGIN
    -- Only when the old title's words do not find it (none, or the index out of step): the scan.
    DELETE FROM search_index WHERE rowid IN (
        SELECT s.rowid FROM (SELECT 1 WHERE NOT EXISTS (
            SELECT 1 FROM search_index WHERE search_index MATCH 'name : "' || replace(replace(replace(replace(replace(OLD.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '"', '""') || '"' AND kind = 'recording' AND entity_id = OLD.id)) g
        CROSS JOIN search_index s WHERE s.kind = 'recording' AND s.entity_id = OLD.id);
    DELETE FROM search_index WHERE rowid IN (
        SELECT rowid FROM search_index WHERE search_index MATCH 'name : "' || replace(replace(replace(replace(replace(OLD.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '"', '""') || '"' AND kind = 'recording' AND entity_id = OLD.id);
    INSERT INTO search_index (name, kind, entity_id) VALUES (CASE WHEN replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '$', 's'), '.', ''), ',', ''), '-', ''), '/', ''), '\', ''), '!', ''), '&', ''), '*', ''), '+', ''), ':', ''), ';', ''), '?', ''), '@', ''), '#', ''), '(', ''), ')', ''), '[', ''), ']', ''), '"', ''), '“', ''), '”', ''), '_', ''), '~', ''), '…', ''), '–', ''), '—', ''), '·', ''), '|', ''), '%', ''), '^', ''), '=', ''), '<', ''), '>', ''), ' ', '') <> replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', '') THEN replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', '') || ' ' || replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', ''), '$', 's'), '.', ''), ',', ''), '-', ''), '/', ''), '\', ''), '!', ''), '&', ''), '*', ''), '+', ''), ':', ''), ';', ''), '?', ''), '@', ''), '#', ''), '(', ''), ')', ''), '[', ''), ']', ''), '"', ''), '“', ''), '”', ''), '_', ''), '~', ''), '…', ''), '–', ''), '—', ''), '·', ''), '|', ''), '%', ''), '^', ''), '=', ''), '<', ''), '>', ''), ' ', '') ELSE replace(replace(replace(replace(NEW.title, '''', ''), '’', ''), '‘', ''), 'ʼ', '') END, 'recording', NEW.id);
END;
