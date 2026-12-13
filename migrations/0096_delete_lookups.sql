-- Deleting an edition checked every album for a preferred or listened-to
-- edition pointing at it (the foreign keys on release_group), with no index
-- on either column: two walks of release_group, 29,000 rows a deleted
-- edition, 3.75 million on 12 Dec while unofficial albums were removed.
-- Few albums set either, so partial indexes; `col = ?` uses them.
CREATE INDEX release_group_preferred_release ON release_group (preferred_release_id) WHERE preferred_release_id IS NOT NULL;
CREATE INDEX release_group_listen_release ON release_group (listen_release_id) WHERE listen_release_id IS NOT NULL;

-- Removing an album clears the anomalies naming it, open or not, which the
-- open-only indexes (0080) could not serve: every anomaly read each time
-- (14,700). Whole indexes serve both that and the open-only lookups.
DROP INDEX anomaly_open_a;
DROP INDEX anomaly_open_b;
CREATE INDEX anomaly_entity_a ON anomaly (entity_type, entity_a);
CREATE INDEX anomaly_entity_b ON anomaly (entity_type, entity_b);
