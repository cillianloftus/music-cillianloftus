import { describe, expect, it } from 'vitest';
import { titlesToTry } from './recording-match';

describe('titles tried for a song Spotify is playing', () => {
  it('tries the title without its guests', () => {
    expect(titlesToTry('Bad Lil Vibe (feat. Jeremih)')).toContain('Bad Lil Vibe');
    expect(titlesToTry('Lucky You (feat. Joyner Lucas)')).toContain('Lucky You');
  });

  it('still tries Spotify’s versions without the dash', () => {
    expect(titlesToTry('Slow Motion - Remastered')).toContain('Slow Motion');
    expect(titlesToTry('Rent Free - feat. GRACEY')).toContain('Rent Free');
  });

  it('keeps the title as given first', () => {
    expect(titlesToTry('Patience (feat. YUNGBLUD & Polo G)')[0]).toBe('Patience (feat. YUNGBLUD & Polo G)');
  });
});
