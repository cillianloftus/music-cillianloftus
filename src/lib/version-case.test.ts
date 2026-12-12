import { describe, expect, it } from 'vitest';
import { tidyVersionCase } from './version-case';

describe('version words in lower case', () => {
  it('capitalises them in brackets and after a dash', () => {
    expect(tidyVersionCase('Lil Boi (Big Talk) (remix)')).toBe('Lil Boi (Big Talk) (Remix)');
    expect(tidyVersionCase('Song [radio edit]')).toBe('Song [Radio Edit]');
    expect(tidyVersionCase('Song - live at wembley')).toBe('Song - Live at Wembley');
    expect(tidyVersionCase('Song (vip mix)')).toBe('Song (VIP Mix)');
    expect(tidyVersionCase('Song (sped up)')).toBe('Song (Sped Up)');
  });

  it('leaves capitals, all capitals and other brackets alone', () => {
    expect(tidyVersionCase('Song (Remix)')).toBe('Song (Remix)');
    expect(tidyVersionCase('Song (REMIX)')).toBe('Song (REMIX)');
    expect(tidyVersionCase('Song (Jack Harlow remix)')).toBe('Song (Jack Harlow remix)');
    expect(tidyVersionCase('Song (feat. someone)')).toBe('Song (feat. someone)');
    expect(tidyVersionCase('lowercase title')).toBe('lowercase title');
    expect(tidyVersionCase("cassini's division (demo)")).toBe("cassini's division (demo)");
    expect(tidyVersionCase('She Needs Me (remix) (ringtone)')).toBe('She Needs Me (Remix) (Ringtone)');
    expect(tidyVersionCase('song - part two')).toBe('song - part two');
  });
});
