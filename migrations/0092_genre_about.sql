-- Migration number: 0092
--
-- What a genre is, from Wikipedia (11 Dec: genre pages explain their genre).
-- Found through Wikidata (an item that is a music genre, Q188451, by the
-- genre's name) and its English article's summary, linked back to it.
-- Filled where empty, never over one set by hand (field_override 'description').
ALTER TABLE genre ADD COLUMN wikidata_id TEXT CHECK (wikidata_id IS NULL OR wikidata_id GLOB 'Q[0-9]*');
ALTER TABLE genre ADD COLUMN description TEXT CHECK (description IS NULL OR (description <> '' AND length(description) <= 2000));
ALTER TABLE genre ADD COLUMN description_url TEXT CHECK (description_url IS NULL OR description_url GLOB 'https://*.wikipedia.org/*');
