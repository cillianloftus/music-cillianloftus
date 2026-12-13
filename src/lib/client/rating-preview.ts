/**
 * The live score under a rating form: what this rating makes the track or
 * album, as it is moved, by the views' own rules (src/lib/scoring.ts; the
 * page's numbers from src/lib/score-preview.ts). A track by gut alone uses
 * its own conversion (the gut level, its artist, its genres); an album
 * blends the rating with what its tracks give. Runs over any
 * form[data-rating-sheet] or gut scale with a preview not yet set up, so
 * Now playing can swap a new track's forms in and call it again.
 *
 * Each move also sends `rating:preview` (detail: quality 0–100 and
 * personal, as `rating:saved` sends them), so a page showing the score
 * elsewhere redraws it at once, before the save lands.
 */
import { ALBUM_KEYS, CRAFT_KEYS, albumComposite, craftComposite } from '../scoring';
import { scoreTone, scoreWord } from '../format';
import type { ScorePreview } from '../score-preview';

/** The gap at a gut score, half steps between their neighbours (scoring.ts, levelGap). */
function levelGap(levels: number[], gut: number): number {
  const g = Math.max(0, Math.min(10, gut));
  const lo = Math.floor(g);
  const hi = Math.ceil(g);
  return lo === hi ? levels[lo]! : levels[lo]! + (levels[hi]! - levels[lo]!) * (g - lo);
}

const signed = (n: number) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(1)}`;

/** A form's score field, 0 to 10, or null when empty. By name alone: not
 *  form.elements.namedItem, which also matches ids, and the slider takes the
 *  field's id (axis-slider.ts), so it found two and read neither. */
const reader = (form: HTMLFormElement) => (name: string) => {
  const field = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (!field || field.value.trim() === '') return null;
  const n = Number(field.value);
  return Number.isFinite(n) && n >= 0 && n <= 10 ? n : null;
};

/** What the form's values make the score (0–100), and how. */
function scoreOf(config: ScorePreview, value: (name: string) => number | null): { score: number | null; explain: string } {
  const { entityType, weights, offset } = config;
  const axes = Object.fromEntries([...CRAFT_KEYS, ...ALBUM_KEYS].map((k) => [k, value(k)]));
  const composite = entityType === 'recording' ? craftComposite(axes, weights) : albumComposite(axes, weights);
  const gut = value('gut_score');
  const conversion = config.conversion;
  const gap = gut === null ? 0 : conversion ? levelGap(conversion.levels, gut) + conversion.extra : offset;
  const own = composite ?? (gut === null ? null : gut + gap);

  if (entityType === 'recording') {
    if (own === null) return { score: null, explain: '' };
    let explain = 'From your gut.';
    if (composite !== null) explain = 'From the parts.';
    else if (conversion) {
      const parts = [conversion.artist && `artist ${signed(conversion.artist * 10)}`, conversion.genre && `genres ${signed(conversion.genre * 10)}`].filter(Boolean);
      explain = `From your gut${parts.length ? `: ${parts.join(', ')}` : ''}.`;
    }
    return { score: Math.max(0, Math.min(100, own * 10)), explain };
  }
  const tracks = config.tracks ?? null;
  const mine = own === null ? null : Math.max(0, Math.min(100, own * 10));
  const { tracks: wt, album_axes: wa } = weights.release;
  const score = tracks === null ? mine : mine === null ? tracks : (wt * tracks + wa * mine) / (wt + wa);
  const explain =
    tracks !== null && mine !== null
      ? `Tracks ${Math.round(tracks)}, this rating ${Math.round(mine)}.`
      : tracks !== null
        ? `From the tracks rated; rate the album to add to it.`
        : 'From this rating alone: no tracks rated yet.';
  return { score, explain };
}

/** Tell the page what the score would be now. */
function announce(form: HTMLFormElement, score: number | null, impact: number) {
  if (score === null) return;
  form.dispatchEvent(new CustomEvent('rating:preview', { bubbles: true, detail: { quality: score, personal: score + impact } }));
}

export function enhancePreviews(root: Document | HTMLElement = document): void {
  // The quick gut scale: nothing drawn in it, the page's score follows it.
  for (const form of root.querySelectorAll<HTMLFormElement>('form[data-gut-scale][data-preview]')) {
    if (form.dataset.ready) continue;
    form.dataset.ready = '1';
    const config = JSON.parse(form.dataset.preview!) as ScorePreview;
    const value = reader(form);
    form.addEventListener('input', () => announce(form, scoreOf(config, value).score, 0));
  }

  for (const form of root.querySelectorAll<HTMLFormElement>('form[data-rating-sheet]')) {
    if (form.dataset.ready) continue;
    form.dataset.ready = '1';
    const out = form.querySelector<HTMLElement>('[data-preview]');
    if (!out || !form.dataset.preview) continue;
    const config = JSON.parse(form.dataset.preview) as ScorePreview;
    const value = reader(form);
    // The impact note only once there is an impact (one already written stays in view).
    const note = form.querySelector<HTMLElement>('[data-impact-note]');
    const noteText = note?.querySelector('textarea');
    const showNote = () => {
      if (note) note.hidden = !(value('impact') ?? 0) && !noteText?.value.trim();
    };
    form.addEventListener('input', showNote);
    showNote();

    const number = out.querySelector<HTMLElement>('[data-preview-score]')!;
    const word = out.querySelector<HTMLElement>('[data-preview-word]')!;
    const how = out.querySelector<HTMLElement>('[data-preview-how]')!;

    const update = (moved: boolean) => {
      const { score, explain } = scoreOf(config, value);
      out.hidden = score === null;
      if (score === null) return;
      const rounded = Math.round(score);
      const impact = value('impact') ?? 0;
      const tone = scoreTone(rounded);
      number.className = `score-number tabular ${tone.className}`;
      number.setAttribute('style', tone.style);
      number.textContent = String(rounded);
      word.textContent = scoreWord(rounded) + (impact ? ` · impact ${impact}` : '');
      how.textContent = explain;
      if (moved) announce(form, score, impact);
    };
    form.addEventListener('input', () => update(true));
    update(false);
  }
}
