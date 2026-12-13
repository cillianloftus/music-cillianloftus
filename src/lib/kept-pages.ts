/**
 * The pages the edge keeps (page-cache.ts isCacheablePage), as URL
 * patterns for the browser to fetch ahead: speculation rules in the page,
 * client/prefetch.ts inside the player's frame. Each without a query and
 * with one (a sort, a tab). No server imports: it is bundled for the browser.
 */

const LISTS = ['/', '/albums', '/artists', '/diary', '/genres', '/insights', '/lists', '/playlists'];
const ONE = ['artist', 'album', 'track', 'genre', 'descriptor', 'year', 'playlist', 'label', 'list'].map((kind) => `/${kind}/:id`);

export const KEPT_PAGE_PATTERNS: string[] = [...LISTS, ...ONE, '/artist/:id/tracks'].flatMap((path) => [path, `${path}\\?*`]);
