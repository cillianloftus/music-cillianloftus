import { describe, expect, it } from 'vitest';
import { cleanBarcode, cleanIsrc } from './review-auto';

describe('codes from Spotify', () => {
  it('keeps an ISRC in its stored form', () => {
    expect(cleanIsrc('us-at2-20-07698')).toBe('USAT22007698');
    expect(cleanIsrc('nonsense')).toBeNull();
    expect(cleanIsrc(undefined)).toBeNull();
  });

  it('keeps a barcode of 8 to 14 digits', () => {
    expect(cleanBarcode('00602567118169')).toBe('00602567118169');
    expect(cleanBarcode('1234')).toBeNull();
    expect(cleanBarcode(null)).toBeNull();
  });
});
