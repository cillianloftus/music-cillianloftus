/**
 * Your files, one after another with nothing between them (11 Dec: Live
 * at Camp Flog Gnaw, one concert split into songs, stuttered at every
 * join). An <audio> element can only start the next file once it hears the
 * last has ended, which always leaves a gap. Here each file is fetched and
 * decoded ahead of time, and the next is started on the audio clock at the
 * very sample the one before ends, so a set split into songs plays as the
 * one recording it was.
 *
 * Only the songs playing and next are held decoded (a few minutes of a
 * 24-bit concert is a hundred megabytes or more as samples): a song too
 * long for the device's memory plays from the <audio> element as before.
 * Browser-only, apart from the pure helpers at the top.
 */

import { levelFor, type LocalTrack } from './local-player';

/** Bytes a song takes decoded: 32-bit samples, stereo, at the device's rate. */
export function decodedBytes(lengthMs: number, rate = 48_000, channels = 2): number {
  return Math.ceil((lengthMs / 1000) * rate) * channels * 4;
}

/**
 * The most one decoded song may take on this device: a share of its memory
 * where the browser says how much it has, less on a phone that does not say.
 */
export function decodeBudget(deviceMemoryGb: number | undefined, phone: boolean): number {
  const mb = 1024 * 1024;
  if (deviceMemoryGb && Number.isFinite(deviceMemoryGb)) return Math.min(512, Math.max(128, deviceMemoryGb * 64)) * mb;
  return (phone ? 192 : 512) * mb;
}

/** Whether a song of this length is decoded ahead (else the <audio> element plays it). */
export function fitsInMemory(lengthMs: number | null | undefined, budget: number, rate = 48_000): boolean {
  return typeof lengthMs === 'number' && lengthMs > 0 && decodedBytes(lengthMs, rate) <= budget;
}

/**
 * How loud to play a song: the album's level, the same for every song of
 * it in the queue (the loudest song's), so a join between two songs of one
 * album never jumps in volume. A song with no album keeps its own.
 */
export function albumLevel(queue: Pick<LocalTrack, 'albumId' | 'loudness'>[], index: number): number {
  const t = queue[index];
  if (!t) return 1;
  if (!t.albumId) return levelFor(t.loudness);
  const levels = queue.filter((q) => q.albumId === t.albumId && q.loudness != null).map((q) => levelFor(q.loudness));
  return levels.length ? Math.min(...levels) : levelFor(t.loudness);
}

/** When a song joined on should start: where the one before it ends, if that is still ahead. */
export function joinTime(startAt: number, duration: number, now: number, margin = 0.01): number | null {
  const at = startAt + duration;
  return at > now + margin ? at : null;
}

interface Segment {
  fileId: string;
  /** Its place in the queue. */
  index: number;
  buffer: AudioBuffer;
  /** The audio clock's time at which the song's first sample plays (earlier, when started part way in). */
  startAt: number;
  source: AudioBufferSourceNode;
  gain: GainNode;
}

export class Gapless {
  readonly ctx: AudioContext;
  private readonly loading = new Map<string, Promise<AudioBuffer | null>>();
  /** Each load's download, so one let go stops downloading (a skip through five
      songs had five whole files, 30–80 MB of FLAC each, still coming in under
      the one playing, 12 Dec). */
  private readonly aborts = new Map<string, AbortController>();
  private readonly ready = new Map<string, AudioBuffer>();
  /** The song playing, and the one joined on to start as it ends. */
  current: Segment | null = null;
  next: Segment | null = null;
  /** The song playing ended with nothing joined on (its position stays at the end). */
  done = false;
  /** The song joined on has begun: its place in the queue. */
  onJoin: ((index: number) => void) | null = null;
  /** The song playing ended with nothing after it. */
  onEnd: (() => void) | null = null;

  private constructor(ctx: AudioContext) {
    this.ctx = ctx;
  }

  /** An engine, where the browser has Web Audio. */
  static make(): Gapless | null {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    try {
      return new Gapless(new Ctx({ latencyHint: 'playback' }));
    } catch {
      return null;
    }
  }

  /** The most one decoded song may take here. */
  budget(): number {
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    const phone = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    return decodeBudget(memory, phone);
  }

  fits(lengthMs: number | null | undefined): boolean {
    return fitsInMemory(lengthMs, this.budget(), this.ctx.sampleRate);
  }

  /** The file fetched and decoded (once; null if it would not decode). */
  load(fileId: string): Promise<AudioBuffer | null> {
    const known = this.loading.get(fileId);
    if (known) return known;
    const abort = new AbortController();
    this.aborts.set(fileId, abort);
    const loading = fetch(`/audio/${fileId}`, { credentials: 'same-origin', signal: abort.signal })
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .then((bytes) => (bytes ? this.ctx.decodeAudioData(bytes) : null))
      .then((buffer) => {
        if (buffer && this.loading.get(fileId) === loading) this.ready.set(fileId, buffer);
        return buffer;
      })
      .catch(() => null)
      .finally(() => {
        if (this.aborts.get(fileId) === abort) this.aborts.delete(fileId);
      });
    this.loading.set(fileId, loading);
    return loading;
  }

  /** Decoded already. */
  buffer(fileId: string): AudioBuffer | null {
    return this.ready.get(fileId) ?? null;
  }

  /** Being fetched or decoded now, not ready yet. */
  pending(fileId: string): boolean {
    return this.loading.has(fileId) && !this.ready.has(fileId);
  }

  /** Only these held decoded: the rest let go. */
  keepOnly(fileIds: (string | null | undefined)[]): void {
    const keep = new Set(fileIds.filter(Boolean));
    for (const id of [...this.loading.keys()]) {
      if (keep.has(id)) continue;
      this.aborts.get(id)?.abort();
      this.aborts.delete(id);
      this.loading.delete(id);
      this.ready.delete(id);
    }
  }

  /** Plays a decoded song from `offset` seconds: now, or at a time on the audio clock. */
  start(fileId: string, index: number, offset: number, level: number, when?: number): boolean {
    const buffer = this.ready.get(fileId);
    if (!buffer) return false;
    this.stop();
    const at = Math.max(when ?? 0, this.ctx.currentTime + 0.03);
    const from = Math.min(Math.max(0, offset), Math.max(0, buffer.duration - 0.01));
    this.current = this.segment(fileId, index, buffer, at - from, level);
    this.current.source.start(at, from);
    this.done = false;
    return true;
  }

  /** The next song joined on at the end of the one playing, to the sample. False when it cannot be (yet). */
  join(fileId: string, index: number, level: number): boolean {
    const now = this.current;
    if (!now || this.done) return false;
    if (this.next?.fileId === fileId && this.next.index === index) return true;
    this.unjoin();
    const buffer = this.ready.get(fileId);
    const at = buffer ? joinTime(now.startAt, now.buffer.duration, this.ctx.currentTime) : null;
    if (!buffer || at === null) return false;
    this.next = this.segment(fileId, index, buffer, at, level);
    this.next.source.start(at);
    return true;
  }

  /** Nothing joined on after all (the order changed, or a seek). */
  unjoin(): void {
    if (this.next) silence(this.next);
    this.next = null;
  }

  /** Everything stopped. */
  stop(): void {
    this.unjoin();
    if (this.current) silence(this.current);
    this.current = null;
    this.done = false;
  }

  /** Seconds into the song playing. */
  position(): number {
    this.promote();
    const s = this.current;
    if (!s) return 0;
    if (this.done) return s.buffer.duration;
    return Math.min(s.buffer.duration, Math.max(0, this.ctx.currentTime - s.startAt));
  }

  duration(): number {
    this.promote();
    return this.current?.buffer.duration ?? 0;
  }

  /** Paused and carried on: the audio clock stops, so a song joined on still starts to the sample. */
  pause(): Promise<void> {
    return this.ctx.state === 'running' ? this.ctx.suspend() : Promise.resolve();
  }

  resume(): Promise<void> {
    return this.ctx.state === 'running' ? Promise.resolve() : this.ctx.resume();
  }

  private segment(fileId: string, index: number, buffer: AudioBuffer, startAt: number, level: number): Segment {
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    const gain = this.ctx.createGain();
    gain.gain.value = level;
    source.connect(gain).connect(this.ctx.destination);
    const s: Segment = { fileId, index, buffer, startAt, source, gain };
    source.onended = () => this.ended(s);
    return s;
  }

  /** The song joined on has started: it is the one playing now. */
  private promote(): void {
    const next = this.next;
    if (!next || this.ctx.currentTime < next.startAt) return;
    const was = this.current;
    this.current = next;
    this.next = null;
    this.done = false;
    if (was) silence(was);
    this.onJoin?.(next.index);
  }

  private ended(s: Segment): void {
    if (s !== this.current) return;
    if (this.next) return this.promote();
    this.done = true;
    this.onEnd?.();
  }
}

/** A song's sound stopped and let go of, without telling anyone it ended. */
function silence(s: Segment): void {
  s.source.onended = null;
  try {
    s.source.stop();
  } catch {}
  s.source.disconnect();
  s.gain.disconnect();
}
