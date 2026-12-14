import { describe, expect, it } from 'vitest';
import { decode, encode } from 'jpeg-js';
import { caption, squareJpeg, suitable, type FeedImage } from './today-cover';

const image = (title: string, description = '', width = 4000, height = 3000): FeedImage => ({
  title,
  thumbnail: { source: 'https://upload.wikimedia.org/x/960px-a.jpg', width: 960, height: 720 },
  image: { source: 'https://upload.wikimedia.org/x/a.jpg', width, height },
  file_page: 'https://commons.wikimedia.org/wiki/File:a.jpg',
  description: { text: description },
});

describe('suitable', () => {
  it('takes a photograph', () => {
    expect(suitable(image('File:Castillo de Hohenwerfen, Werfen, Austria.jpg', 'Corridor inside of castle Hohenwerfen.'))).toBe(true);
    expect(suitable(image('File:Lake at dawn.JPEG', 'A painting-like mist over the lake.'))).toBe(true);
  });

  it('passes over anything not a JPEG: drawings, diagrams, video', () => {
    expect(suitable(image('File:Solar system.svg'))).toBe(false);
    expect(suitable(image('File:Beetle.png'))).toBe(false);
    expect(suitable(image('File:Waves.webm'))).toBe(false);
  });

  it('passes over pictures that are mostly words', () => {
    expect(suitable(image('File:Old town.jpg', 'A map of the old town in 1850.'))).toBe(false);
    expect(suitable(image('File:Shop.jpg', 'Neon signs on a street in Tokyo.'))).toBe(false);
    expect(suitable(image('File:Poster for a 1920s film.jpg'))).toBe(false);
  });

  it('passes over panoramas too wide or tall to crop square', () => {
    expect(suitable(image('File:Valley.jpg', '', 9000, 3000))).toBe(false);
    expect(suitable(image('File:Tower.jpg', '', 1000, 2500))).toBe(false);
  });
});

describe('squareJpeg', () => {
  it('keeps the middle square of a wide picture', () => {
    // 40×20: red on the left quarter, green in the middle half, blue on the right.
    const width = 40;
    const height = 20;
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        data.set(x < 10 ? [255, 0, 0, 255] : x < 30 ? [0, 255, 0, 255] : [0, 0, 255, 255], i);
      }
    const square = squareJpeg(new Uint8Array(encode({ width, height, data }, 95).data));
    const out = decode(square, { useTArray: true });
    expect([out.width, out.height]).toEqual([20, 20]);
    const [r, g, b] = out.data.subarray((10 * 20 + 10) * 4);
    expect(g).toBeGreaterThan(200);
    expect(r! + b!).toBeLessThan(60);
  });
});

describe('caption', () => {
  it('keeps the first sentence', () => {
    expect(caption('Corridor inside of castle Hohenwerfen, Werfen, Austria. The medieval rock castle sits high.')).toBe('Corridor inside of castle Hohenwerfen, Werfen, Austria.');
  });

  it('cuts a long one at a word', () => {
    const c = caption(`A ${'very '.repeat(40)}long sentence`);
    expect(c.length).toBeLessThanOrEqual(140);
    expect(c.endsWith('…')).toBe(true);
    expect(c).not.toMatch(/\s…$/);
  });
});
