/**
 * A list of genres as typed or pasted, read the same way in the browser
 * (ChipInput) and on save (edits.ts): "Conscious Hip Hop, Jazz Rap;
 * Boom Bap", one per line, a bulleted list copied from a page. Each name is
 * tidied (quotes, bullets, numbering and stray full stops off, spaces
 * collapsed, lower case) and matched to a genre already here whatever its
 * hyphens or capitals, so "Hip-Hop" files under "hip hop" rather than
 * making a second genre. No database here: it runs in the browser too.
 */

/** The most genres one track or album keeps. */
export const MAX_GENRES = 20;

/** Spelling-insensitive key for genre names: "hip-hop" and "Hip Hop" are one genre. */
export const genreKey = (name: string) => name.toLowerCase().replace(/[-‐–]/g, ' ').replace(/\s+/g, ' ').trim();

/** Commas, semicolons, line breaks, tabs, bullets and pipes separate; a slash does not ("hip hop/rap" may be one name somewhere). */
const SEPARATORS = /[,;\n\r\t•·|]+/;

/** One pasted name, tidied: "  1. “Jazz Rap”. " is "jazz rap". */
export function tidyGenre(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*–—]|\d+[.)])\s+/, '')
    .replace(/^[\s"'“”‘’([]+|[\s"'“”‘’)\].]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The genres in a typed or pasted list, in order and once each, at most
 * MAX_GENRES. `known` are the names already here: a name matching one by
 * genreKey takes its spelling.
 */
export function parseGenreList(text: string, known: Iterable<string> = []): string[] {
  const byKey = new Map<string, string>();
  for (const name of known) byKey.set(genreKey(name), name);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of text.split(SEPARATORS)) {
    const tidy = tidyGenre(part);
    if (!tidy) continue;
    const key = genreKey(tidy);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(byKey.get(key) ?? tidy);
  }
  return out.slice(0, MAX_GENRES);
}

/** Whether text holds more than one name: a paste to split into chips rather than leave in the box. */
export const isList = (text: string) => SEPARATORS.test(text);
