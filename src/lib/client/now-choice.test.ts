import { describe, expect, it } from 'vitest';
import { showLocal } from './now-choice';

const file = (playing: boolean) => ({ playing, title: 'Dustcutter', source: 'file' as const });
const spotify = (playing: boolean, title = 'HUMBLE.') => ({ playing, track: { title } });

describe('the Now playing bar', () => {
  it('shows your files while they play, or while nothing else does', () => {
    expect(showLocal(file(true), null)).toBe(true);
    expect(showLocal(file(false), spotify(false))).toBe(true);
    expect(showLocal(file(true), spotify(true))).toBe(true);
  });

  it('moves to Spotify once you go on to it from paused files (11 Dec)', () => {
    expect(showLocal(file(false), spotify(true))).toBe(false);
  });

  it('moves to Spotify when the player says one song on Spotify and Spotify plays another', () => {
    expect(showLocal({ playing: true, title: 'Holy', source: 'spotify' }, spotify(true, 'HUMBLE.'))).toBe(false);
    expect(showLocal({ playing: true, title: 'HUMBLE.', source: 'spotify' }, spotify(true, 'HUMBLE.'))).toBe(true);
  });

  it('never shows a player that is not there', () => {
    expect(showLocal(null, spotify(true))).toBe(false);
  });
});
