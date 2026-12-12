/**
 * Version words written all in lower case, capitalised: "Lil Boi (Big
 * Talk) (remix)" reads "(Remix)", "Song - live at wembley" reads "- Live at
 * Wembley" (12 Dec, Cillian: all lower case "drives me nuts"). Only a
 * bracket or a " - " tail that names a version (remix, demo, acoustic,
 * live…) and has no capital in it at all is touched: "(Remix)" stays, and
 * so does "(REMIX)", which is the artist's choice. So does a title with no
 * capital anywhere ("cassini's division (demo)"): all lower case there is
 * the artist's style, not a slip. Imports apply it (import/write.ts); the
 * library's titles were fixed once by migration 0093, generated with it.
 */

const VERSION_WORDS =
  /\b(re-?mix(es|ed)?|rmx|refix|re-?edit|mix|edit|re-?work(ed)?|flip|vip|bootleg|sped[ -]?up|speed ?up|slowed|reverb|nightcore|acoustic|live|demo|instrumental|a ?cappella|acapella|version|stripped|extended|piano|orchestral|mash-?up|remake|re-?recorded|unplugged|rendition|dub|session|remaster(ed)?|radio|explicit|clean|interlude|skit|intro|outro|original|deluxe|bonus|alternate|alt|take|reprise|ringtone|edited|unreleased|snippet|freestyle|cypher|medley|outtake|rehearsal|mono|stereo|karaoke|a cappella)\b/;

/** Small words that stay small inside a phrase ("Live at Wembley"). */
const SMALL = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'vs', 'vs.', 'with', 'x']);
/** Words written in capitals. */
const CAPITALS: Record<string, string> = { vip: 'VIP', rmx: 'RMX', '8d': '8D', bbc: 'BBC', mtv: 'MTV', npr: 'NPR', dj: 'DJ' };

function capitalise(phrase: string): string {
  let first = true;
  return phrase.replace(/[\p{L}\p{N}][\p{L}\p{N}'’.]*/gu, (word) => {
    const lower = word.toLowerCase();
    const out = CAPITALS[lower] ?? (!first && SMALL.has(lower) ? lower : word.charAt(0).toUpperCase() + word.slice(1));
    first = false;
    return out;
  });
}

/** A part to fix: it names a version and has letters, none of them capitals. */
const fixable = (part: string) => VERSION_WORDS.test(part) && /\p{Ll}/u.test(part) && !/\p{Lu}/u.test(part);

export function tidyVersionCase(title: string): string {
  if (!/\p{Lu}/u.test(title)) return title;
  let out = title.replace(/([([])([^)\]]+)([)\]])/gu, (match, open: string, inner: string, close: string) =>
    fixable(inner) ? `${open}${capitalise(inner)}${close}` : match,
  );
  out = out.replace(/(\s[-–—]\s)([^-–—()[\]]+)$/u, (match, dash: string, tail: string) => (fixable(tail) ? `${dash}${capitalise(tail)}` : match));
  return out;
}
