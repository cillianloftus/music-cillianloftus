/**
 * Which the Now playing bar shows: your own files' player (local-player.ts)
 * or Spotify. The player used to win whenever it was open, so after
 * listening to your files and moving on to Spotify the bar stayed on the
 * paused file until the app was closed (11 Dec). Now Spotify wins when it
 * is playing and the player is not, or when the player says it is playing
 * a song on Spotify but Spotify is playing something else (you chose a
 * song in Spotify itself). Pure, for the test.
 */

export interface LocalSide {
  playing: boolean;
  title: string;
  source: 'file' | 'spotify';
}

export interface SpotifySide {
  playing: boolean;
  track: { title: string } | null;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function showLocal(local: LocalSide | null, spotify: SpotifySide | null): boolean {
  if (!local) return false;
  const spotifyOn = Boolean(spotify?.playing && spotify.track);
  if (!spotifyOn) return true;
  if (!local.playing) return false;
  if (local.source === 'spotify' && !same(local.title, spotify!.track!.title)) return false;
  return true;
}
