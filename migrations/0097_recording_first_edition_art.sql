-- Migration number: 0097
--
-- v_recording_first_art: within an album, the cover of the edition the
-- song first came out on, not always the standard edition's (Cillian, 14
-- Dec: the nine songs only on I Didn't Mean To Haunt You's deluxe showed
-- the original cover; they take the deluxe's, the eleven original songs
-- keep the original's).
--
-- Which album still goes as before (the one first out, albums before
-- singles on the same date). Inside it: the standard edition when the song
-- is on it, else the earliest edition with the song and a cover of its
-- own, else the standard edition's cover.
DROP VIEW v_recording_first_art;

CREATE VIEW v_recording_first_art AS
SELECT rec.id AS recording_id,
       (SELECT coalesce(r.art_key, x.art_key)
        FROM track t
        JOIN release r ON r.id = t.release_id
        JOIN release_group g ON g.id = r.release_group_id
        JOIN v_release_group_canonical c ON c.release_group_id = g.id
        JOIN release x ON x.id = c.release_id
        WHERE t.recording_id = rec.id AND x.art_key IS NOT NULL
        ORDER BY g.first_release_date IS NULL,
                 substr(g.first_release_date || '-99-99', 1, 10),
                 g.type <> 'album',
                 g.created_at,
                 g.id,
                 r.id <> x.id,
                 r.art_key IS NULL,
                 substr(coalesce(r.date, '9999') || '-99-99', 1, 10),
                 r.id
        LIMIT 1) AS art_key,
       (SELECT g.id
        FROM track t
        JOIN release r ON r.id = t.release_id
        JOIN release_group g ON g.id = r.release_group_id
        JOIN v_release_group_canonical c ON c.release_group_id = g.id
        JOIN release x ON x.id = c.release_id
        WHERE t.recording_id = rec.id AND x.art_key IS NOT NULL
        ORDER BY g.first_release_date IS NULL,
                 substr(g.first_release_date || '-99-99', 1, 10),
                 g.type <> 'album',
                 g.created_at,
                 g.id
        LIMIT 1) AS release_group_id
FROM recording rec;
