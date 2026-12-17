import { describe, expect, it } from 'vitest';
import { sameAlbum } from './match';
import type { SpotifyClient } from './client';
import { ensurePlaylist, isSmallJpeg } from './push';

describe('ensurePlaylist', () => {
  it('sends a description on one line, within Spotify’s length', async () => {
    const sent: { description: string }[] = [];
    const spotify = { put: async (_path: string, body: { description: string }) => void sent.push(body) } as unknown as SpotifyClient;
    await ensurePlaylist(spotify, 'p1', { name: 'Today', description: `Cover: Original:  Nina R\n\nDerivative work:  X ${'a'.repeat(400)}` });
    expect(sent[0].description).toMatch(/^Cover: Original: Nina R Derivative work: X a/);
    expect(sent[0].description).not.toMatch(/\n/);
    expect(sent[0].description.length).toBeLessThanOrEqual(300);
  });
});

const jpeg = (size: number) => {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return bytes;
};

describe('isSmallJpeg', () => {
  it('accepts a JPEG within Spotify’s cover limit', () => {
    expect(isSmallJpeg(jpeg(16_682))).toBe(true);
    expect(isSmallJpeg(jpeg(190_000))).toBe(true);
  });

  it('refuses anything too big for 256 KB of base64, or not a JPEG', () => {
    expect(isSmallJpeg(jpeg(190_001))).toBe(false);
    const png = new Uint8Array(5000);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    expect(isSmallJpeg(png)).toBe(false);
    expect(isSmallJpeg(new Uint8Array(0))).toBe(false);
  });
});

describe('sameAlbum', () => {
  const track = (name: string, album_type = 'album') => ({ id: 't', name: 'Dreams', artists: [], album: { id: 'a', name, album_type } });

  it('matches the recording’s album, edition words aside', () => {
    expect(sameAlbum({ album_title: 'Rumours' }, track('Rumours (Super Deluxe)'))).toBe(true);
  });

  it('never takes a compilation or another album', () => {
    expect(sameAlbum({ album_title: 'Rumours' }, track('Rumours', 'compilation'))).toBe(false);
    expect(sameAlbum({ album_title: 'Rumours' }, track('50 Years – Don’t Stop'))).toBe(false);
    expect(sameAlbum({ album_title: null }, track('Rumours'))).toBe(false);
  });
});
