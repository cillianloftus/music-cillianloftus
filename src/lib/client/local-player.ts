/**
 * Your own files, playing on while you move about the site, the way
 * Spotify's app does (17 Nov). Browser-only.
 *
 * A page that is left takes its audio with it, so the first Play turns the
 * page into a shell: the audio stays in it, and the site carries on in a
 * frame over the whole screen, each page loading there as it always has.
 * The shell keeps its address and title in step with the frame, so the
 * address bar, reloading and the back button behave as before (a reload
 * stops the music, as it would anywhere). Later Plays, from any page in the
 * frame, hand the shell a new queue.
 *
 * Everything else hears about it on a BroadcastChannel ('local-player'):
 * the mini player (NowBar), Now playing (rating and lyrics as it plays) and
 * /play, which can also host the player on its own (opened directly, or
 * kept on the device to play with no signal). They steer it with commands
 * on the same channel.
 */

import { albumLevel, Gapless } from './gapless';
import { becomeShell, shellAbove } from './shell';

export interface LocalTrack {
  /** Your uploaded file, played here; or, with none, */
  fileId: string | null;
  /** the song on Spotify, which Spotify plays while this keeps time (a mixed queue). */
  spotifyId?: string | null;
  recordingId: string;
  title: string;
  artist: string;
  album: string | null;
  albumId: string | null;
  artKey: string | null;
  lengthMs: number | null;
  /** Your file's measured loudness (LUFS), to play it as loud as Spotify plays its songs. */
  loudness?: number | null;
}

/**
 * The loudness Spotify plays songs at (its "normal" setting, -14 LUFS).
 * Your files are turned down to it, so a loud master (Griptape, 17 Nov)
 * sits with the Spotify songs around it rather than jumping out.
 */
const TARGET_LUFS = -14;

/** How loud to play a file: down to the target, never up (that would clip). */
export function levelFor(loudness: number | null | undefined): number {
  if (loudness == null || !Number.isFinite(loudness)) return 1;
  return Math.min(1, Math.max(0.05, 10 ** ((TARGET_LUFS - loudness) / 20)));
}

/** What the player says is on, every couple of seconds and at each change. */
export interface LocalState {
  recordingId: string;
  title: string;
  artist: string;
  album: string | null;
  albumId: string | null;
  artKey: string | null;
  /** A small cover, for the mini player. */
  art: string | null;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  index: number;
  queue: { recordingId: string; title: string }[];
  shuffle: boolean;
  repeat: Repeat;
  /** Where the song is playing from: your file here, or Spotify. */
  source: 'file' | 'spotify';
  /** Something to tell the listener (a tap needed, a file that will not play). */
  problem: string | null;
}

export type LocalMessage =
  | { type: 'state'; state: LocalState }
  | { type: 'hello' }
  | { type: 'stopped' }
  | { type: 'command'; cmd: 'toggle' | 'play' | 'pause' | 'next' | 'previous' }
  | { type: 'command'; cmd: 'seek'; ms: number }
  | { type: 'command'; cmd: 'jump'; index: number }
  | { type: 'command'; cmd: 'shuffle'; on: boolean }
  | { type: 'command'; cmd: 'repeat'; mode: Repeat };

/** Off, the whole queue again, or this song again. */
export type Repeat = 'off' | 'all' | 'one';

export const CHANNEL = 'local-player';

declare global {
  interface Window {
    __localPlayer?: LocalPlayer;
    /** Makes (or answers) this window's player: for a frame below when this window is the shell. */
    __makeLocalPlayer?: () => LocalPlayer;
  }
}

/** A moment of silence: played inside the tap, so the phone lets the real song start once its queue arrives. */
const SILENCE = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAACAgA==';

const HELD = 'listens-waiting';

/** How long a Play waits for the song decoded (gapless.ts), so even its first join is to the sample. */
const DECODE_WAIT_MS = 1500;
/** A touch screen: a phone, on a phone's connection. */
const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
/**
 * A phone with its screen off: Android stops the Web Audio clock there and the
 * music stopped with it (Cillian, 28 Dec), so the <audio> element plays (gaps
 * between songs, but it plays on) until the screen is on again.
 */
const screenOff = () => coarse() && typeof document !== 'undefined' && document.visibilityState === 'hidden';

/**
 * What is on, kept in the tab (sessionStorage) so a reload carries on from
 * the same second (17 Nov: refreshing to see an edit stopped the music).
 */
const RESUME = 'local-player-resume';
/** A song left playing is picked up after a reload this soon; one left paused, for longer. */
const RESUME_PLAYING_MS = 10 * 60_000;
const RESUME_PAUSED_MS = 6 * 3_600_000;
/**
 * Spotify is only started by something done just now (Cillian, 17 Dec: it kept
 * starting on his PC out of nowhere). Past this, a song left waiting for Spotify,
 * a reload's song waiting for a tap, and a play from media keys or headphones
 * on a Spotify song paused this long all stay put.
 */
export const SPOTIFY_STALE_MS = 10 * 60_000;

interface Resume {
  queue: LocalTrack[];
  index: number;
  positionMs: number;
  playing: boolean;
  at: number;
  shuffle?: boolean;
  repeat?: Repeat;
  order?: number[];
  preferSpotify?: boolean;
  spotifyOff?: boolean;
}

/** A song both uploaded and on Spotify: which plays it (the setting on Manage, play-queue.ts playPrefer). */
export type PlayPrefer = 'spotify' | 'file';

export class LocalPlayer {
  queue: LocalTrack[] = [];
  index = 0;
  problem: string | null = null;
  /** Songs on Spotify play there even when uploaded, so they count in Spotify's own history (Wrapped). */
  preferSpotify = false;
  /** Spotify would not play this queue (no device, refused): your files play what they can. Until the next Play. */
  spotifyOff = false;

  /**
   * The file to play a song from, or null for Spotify: your file when it
   * is all there is, when files come first, or when Spotify cannot play
   * (offline, or it refused this queue).
   */
  fileFor(t: LocalTrack): string | null {
    if (!t.fileId) return null;
    if (this.preferSpotify && t.spotifyId && !this.spotifyOff && navigator.onLine) return null;
    return t.fileId;
  }
  shuffle = false;
  repeat: Repeat = 'off';
  /** The queue's songs (their places in it) in the order they play: as listed, or shuffled. */
  order: number[] = [];
  private readonly channel = 'BroadcastChannel' in window ? new BroadcastChannel(CHANNEL) : null;
  /**
   * A Spotify song of the queue: Spotify plays it, and this keeps its time
   * (from where it was last known, counting on while playing) to start what
   * follows when it ends. Meanwhile silence plays here, so a phone keeps the
   * page awake with its screen off and the lock screen shows this song.
   */
  private remote: {
    id: string;
    offsetMs: number;
    at: number;
    playing: boolean;
    durationMs: number;
    startedAt: number;
    /** When the start was sent, to learn how long Spotify takes to be heard. */
    sentAt?: number;
    /** Spotify was told to stop just before the end, so what follows starts clean. */
    pauseSent?: boolean;
    /** Spotify was playing the song before (a warm start); else it was paused or idle. */
    warm?: boolean;
  } | null = null;
  /**
   * The audio that plays now, and a second that loads the next of your files
   * while this one plays: at the end they swap, and the next starts at once
   * rather than after its first bytes arrive (17 Nov: gaps between files).
   */
  audio: HTMLAudioElement;
  private spare: HTMLAudioElement;
  private spareFor: string | null = null;
  /** The timers that end a song a moment early, for Spotify's sake (schedule()). */
  private timers: ReturnType<typeof setTimeout>[] = [];
  /** A Spotify song started ahead, as your file before it ends, so it begins as that one stops. */
  private prestarted: { id: string; sentAt: number } | null = null;
  /**
   * How long Spotify takes to act on each kind of command, learnt as it goes
   * and kept on this device (spotifyHabits). A start is timed by when its
   * sound began (Spotify's own place in the song), not by when the site
   * answered: the device takes a second or two more to be heard (11 Dec:
   * four or five seconds between your file and a Spotify song).
   */
  private latency: Record<string, number> = { start: 1500, pause: 400, play: 400, seek: 400, ...spotifyHabits().latency };
  /**
   * How long recent starts took to be heard, two kinds kept apart (15 Dec:
   * gaps between your files and Spotify): warm, Spotify playing the song
   * before; cold, Spotify paused through one of your files, which takes it
   * longer to wake. One average of both left a gap after every file and cut
   * the end off Spotify songs, see-sawing; the middle of the last few, not an
   * average, so one slow start does not throw the next.
   */
  private starts: Starts = spotifyHabits().starts;

  /** How long a start of this kind takes to be heard, by the last few. */
  private startLatency(kind: keyof Starts): number {
    const own = this.starts[kind];
    const any = own.length ? own : kind === 'cold' ? this.starts.warm : this.starts.cold;
    return any.length ? median(any) : this.latency.start!;
  }
  /** The device Spotify played the last song on: the next start goes straight there. */
  private device: string | null = spotifyHabits().device;
  private remoteFailures = 0;
  private lastPoll = 0;
  /** The song on now: when it began and how much was heard, seeks aside. */
  private listen: { recordingId: string; startedAt: string | null; heardMs: number; lastAt: number | null } | null = null;
  /**
   * Your files decoded and joined to the sample (gapless.ts), made at the
   * first need; null where the browser has no Web Audio. While it plays a
   * song, the element loops silence, as for a Spotify song, so the lock
   * screen, headphones and a phone's screen-off playing all carry on.
   */
  private engine: Gapless | null = null;
  private engineMade = false;
  /** The song on plays from the engine. */
  private web: { fileId: string } | null = null;
  /** The next song, set going on the engine for the moment the element's song ends (the first join of a Play). */
  private armed: { index: number; fileId: string } | null = null;
  /** The next song being decoded (its place and file), so it is asked for once. */
  private preparedFor: string | null = null;
  /** Counts each change of song, so what was set going for an earlier one lets it be. */
  private turn = 0;
  /** Seconds the engine's clock has stood still while it should be playing (a phone that stopped it). */
  private stalled = 0;
  /** Times the song's file has been asked for again after its download broke off. */
  private reloads = 0;

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
    this.spare = audio.cloneNode() as HTMLAudioElement;
    this.spare.removeAttribute('src');
    (audio.parentNode ?? document.body).appendChild(this.spare);
    // Both elements heard; only the one playing now counts.
    const on = (type: string, handler: () => void) => {
      for (const el of [audio, this.spare]) el.addEventListener(type, () => el === this.audio && this.queue.length > 0 && handler());
    };
    on('play', () => {
      this.problem = null;
      const remote = this.remote;
      if (remote && !remote.playing) {
        remote.playing = true;
        remote.at = Date.now();
        void this.sendSpotify({ action: 'play' });
      }
      // One of your files starting or resuming: Spotify, if it plays on from its
      // own app, stops (Cillian, 15 Dec). The server asks before pausing.
      if (!remote) void this.sendSpotify({ action: 'hush' });
      if (this.web) void this.engine?.resume().catch(() => {});
      if (this.listen && !this.listen.startedAt) this.listen.startedAt = new Date().toISOString();
      if (this.listen) this.listen.lastAt = performance.now();
      this.schedule();
      this.broadcast();
    });
    on('seeked', () => this.schedule());
    on('pause', () => {
      const remote = this.remote;
      if (remote?.playing) {
        remote.offsetMs = this.remotePosition();
        remote.at = Date.now();
        remote.playing = false;
        void this.sendSpotify({ action: 'pause' });
      }
      // The audio clock stops with it, so a song joined on still starts to the sample.
      if (this.web) void this.engine?.pause().catch(() => {});
      this.disarm();
      this.clearTimers();
      this.hear();
      this.broadcast();
    });
    on('seeking', () => {
      // (The silence under an engine's song seeks each time it loops round: nothing to undo.)
      if (!this.web) this.disarm();
      // Listening resumes from the new place; the jump itself is not heard.
      this.hear();
      if (this.listen) this.listen.lastAt = this.audio.paused ? null : performance.now();
    });
    // The element's song ended: the next already playing on the engine (armed), or started now.
    on('ended', () => (this.armed ? this.adopt() : this.finished()));
    on('error', () => {
      if (this.remote || this.web) return;
      // A download cut off (a phone between networks, a long FLAC): asked for again
      // from where it was, twice, before saying so.
      const fileId = this.audio.getAttribute('src')?.match(/^\/audio\/([^/?#]+)/)?.[1];
      if (fileId && this.reloads < 2 && navigator.onLine !== false) {
        this.reloads++;
        const audio = this.audio;
        const at = audio.currentTime;
        audio.src = `/audio/${fileId}`;
        if (at > 0) audio.addEventListener('loadedmetadata', () => (audio.currentTime = at), { once: true });
        void this.play();
        return;
      }
      this.problem = 'This file would not play here.';
      this.broadcast();
    });
    on('loadedmetadata', () => {
      this.broadcast();
      // Your file knows its length when nothing else gave one (fillLength): kept for the album page.
      const t = this.queue[this.index];
      const ms = this.audio.duration * 1000;
      if (t && t.fileId && !this.remote && !this.web && t.lengthMs == null && Number.isFinite(ms) && ms > 1000) {
        t.lengthMs = Math.round(ms);
        void fetch('/api/write/audio/length', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recording: t.recordingId, ms: t.lengthMs }),
        }).catch(() => null);
      }
    });
    on('timeupdate', () => {
      this.hear();
      // A couple of seconds in (or at once in a short song: an intro, an interlude), the
      // next file starts loading (decoding, or on the spare).
      // While this song still downloads on the element, the next (30–80 MB as FLAC) waits
      // until it is in, or the last minute and a half: both at once starved the one playing.
      if (!this.remote && this.roomForNext() && (this.fileTime() > 2 || this.fileDuration() - this.fileTime() < 20)) this.prepareNext();
      if (!this.remote && !this.web) this.arm();
      const duration = this.fileDuration();
      if (!this.remote && 'mediaSession' in navigator && duration && 'setPositionState' in navigator.mediaSession) {
        try {
          navigator.mediaSession.setPositionState({
            duration,
            position: Math.min(duration, this.fileTime()),
            playbackRate: this.web ? 1 : this.audio.playbackRate,
          });
        } catch {}
      }
    });

    // The phone's lock screen, headphones and car.
    if ('mediaSession' in navigator) {
      const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
        // Headphones connecting and Windows' media keys send play too: a Spotify song paused long
        // ago is not woken by them (it played on his PC out of nowhere, 17 Dec).
        ['play', () => (this.remote && !this.remote.playing && Date.now() - this.remote.at > SPOTIFY_STALE_MS ? undefined : void this.play())],
        ['pause', () => this.audio.pause()],
        ['previoustrack', () => this.previous()],
        ['nexttrack', () => this.next()],
        ['seekto', (d) => d.seekTime !== undefined && this.seekTo(d.seekTime * 1000)],
      ];
      for (const [action, handler] of actions) {
        try {
          navigator.mediaSession.setActionHandler(action, handler);
        } catch {}
      }
    }

    // Say what is on every couple of seconds (so a closed player is noticed),
    // answer a page that has just opened, and take its commands.
    this.channel?.addEventListener('message', (event) => this.command(event.data as LocalMessage));
    setInterval(() => this.queue.length > 0 && this.broadcast(), 2000);
    // A Spotify song's clock: its end starts what follows; Spotify is asked now and then.
    setInterval(() => {
      this.tickRemote();
      this.watch();
    }, 1000);
    addEventListener('pagehide', () => {
      this.hear();
      this.report(true);
      this.keep();
      this.channel?.postMessage({ type: 'stopped' } satisfies LocalMessage);
    });
    void this.sendHeld();
    addEventListener('online', () => void this.sendHeld());
    // Back on the site after opening Spotify: a song left waiting for it starts.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.retrySpotify();
      else if (screenOff()) this.handOver();
    });
  }

  /** Inside the tap that started it: lets the phone play once the queue has arrived. */
  prime(): void {
    // The audio clock may only start inside a tap: this is one.
    void this.gapless()?.resume().catch(() => {});
    if (this.queue.length > 0 || this.audio.getAttribute('src')) return;
    this.audio.src = SILENCE;
    void this.audio.play().catch(() => {});
  }

  load(queue: LocalTrack[], start: number, play: boolean, prefer: PlayPrefer = 'file'): void {
    this.hear();
    this.report();
    this.preferSpotify = prefer === 'spotify';
    this.spotifyOff = false;
    // Copied, so a queue made in a page that is then left is not held through it.
    this.queue = queue.map((t) => ({ ...t }));
    this.order = this.shuffle ? shuffled(this.queue.length, start) : this.queue.map((_, i) => i);
    this.go(start, play);
  }

  /** Where a reload should carry on from (pagehide, and with each word on the channel). */
  keep(): void {
    if (this.queue.length === 0) return;
    // The whole queue played out: nothing to carry on with.
    if (!this.remote && (this.web ? this.engine?.done : this.audio.ended) && this.repeat === 'off' && this.order.indexOf(this.index) === this.order.length - 1) {
      try {
        sessionStorage.removeItem(RESUME);
      } catch {}
      return;
    }
    const saved: Resume = {
      queue: this.queue,
      index: this.index,
      positionMs: this.remote ? this.remotePosition() : Math.round(this.fileTime() * 1000),
      playing: this.remote ? this.remote.playing : !this.audio.paused,
      at: Date.now(),
      shuffle: this.shuffle,
      repeat: this.repeat,
      order: this.order,
      preferSpotify: this.preferSpotify,
      spotifyOff: this.spotifyOff,
    };
    try {
      sessionStorage.setItem(RESUME, JSON.stringify(saved));
    } catch {}
  }

  /** Back where a reload left it: the same song, the same second, playing if it was. */
  resume(saved: Resume): void {
    this.queue = saved.queue;
    this.shuffle = saved.shuffle ?? false;
    this.repeat = saved.repeat ?? 'off';
    this.preferSpotify = saved.preferSpotify ?? false;
    this.spotifyOff = saved.spotifyOff ?? false;
    this.order = saved.order?.length === saved.queue.length ? saved.order : saved.queue.map((_, i) => i);
    this.go(saved.index, saved.playing, saved.positionMs, true);
    // A browser that will not start sound by itself after a reload starts it at the first
    // tap or key anywhere (the frame's pages pass theirs on: wirePlayLinks).
    if (saved.playing) this.waitingForTap = Date.now();
  }

  /** When a reload's song was left to play on, the browser wanting a tap first (0: none waits). */
  waitingForTap = 0;

  /** A tap or key anywhere soon after: carry on, if a reload left the music waiting for one. */
  tapped(): void {
    const since = this.waitingForTap;
    this.waitingForTap = 0;
    if (!since || Date.now() - since > SPOTIFY_STALE_MS) return;
    if (this.audio.paused) void this.play();
  }

  go(i: number, play: boolean, fromMs = 0, resuming = false): void {
    if (this.queue.length === 0) return;
    // The song leaving (ended or skipped): its listen, as far as it went.
    this.hear();
    this.report();
    this.index = (i + this.queue.length) % this.queue.length;
    const t = this.queue[this.index]!;
    const turn = ++this.turn;
    this.disarm();
    this.preparedFor = null;
    // Leaving a Spotify song for one of your files: Spotify stops (a Spotify song next replaces it anyway).
    const leaving = this.remote;
    this.remote = null;
    this.clearTimers();
    const file = this.fileFor(t);
    this.reloads = 0;
    if (leaving?.playing && file && !leaving.pauseSent) void this.sendSpotify({ action: 'pause' });
    const engine = file ? this.gapless() : this.engine;
    // Downloads for songs skipped past stop here (the next is made ready again later).
    if (file) engine?.keepOnly([file]);
    if (file && !screenOff() && engine?.buffer(file)) {
      // Decoded already (it was next, or played before): from the engine, the next to be joined on.
      if (!play) void engine.pause().catch(() => {});
      engine.start(file, this.index, fromMs / 1000, albumLevel(this.queue, this.index));
      this.web = { fileId: file };
      this.spareFor = null;
      this.silenceUnder();
      this.listen = { recordingId: t.recordingId, startedAt: null, heardMs: 0, lastAt: null };
    } else if (file) {
      engine?.stop();
      this.web = null;
      if (this.spareFor === file && fromMs === 0) {
        // Loaded already: the spare plays, and what played becomes the spare.
        const was = this.audio;
        this.audio = this.spare;
        this.spare = was;
        was.pause();
        was.removeAttribute('src');
        was.load();
      } else {
        this.audio.loop = false;
        this.audio.src = `/audio/${file}`;
      }
      this.spareFor = null;
      this.audio.loop = false;
      this.audio.volume = albumLevel(this.queue, this.index);
      if (fromMs > 0) {
        const audio = this.audio;
        audio.addEventListener('loadedmetadata', () => (audio.currentTime = fromMs / 1000), { once: true });
      }
      this.listen = { recordingId: t.recordingId, startedAt: null, heardMs: 0, lastAt: null };
      // On a phone only when it is on its way already (made ready as the next): fetching
      // it whole for the engine beside the element's own download was every file twice.
      if (play && !screenOff() && engine?.fits(t.lengthMs) && (engine.pending(file) || !coarse())) {
        // A moment's wait for it decoded, so the whole Play is joined to the sample; past
        // that, the element starts it (loaded meanwhile) and the engine takes the next.
        play = false;
        const decoded = engine.load(file);
        void Promise.race([decoded, new Promise<null>((done) => setTimeout(() => done(null), DECODE_WAIT_MS))]).then((buffer) => {
          if (this.turn !== turn) return;
          if (buffer && this.audio.paused) this.go(this.index, true, fromMs);
          else {
            // Not decoded in time: on a phone the element plays it alone, its whole
            // download for the engine dropped (the same file twice at once halved both).
            if (!buffer && coarse()) engine.keepOnly([]);
            void this.play();
          }
        });
      }
    } else {
      // Spotify plays it (and counts the listen, as with any Spotify play); silence here.
      engine?.stop();
      this.web = null;
      this.listen = null;
      this.remote = {
        id: t.spotifyId ?? '',
        offsetMs: fromMs,
        at: Date.now(),
        playing: play,
        durationMs: t.lengthMs ?? 0,
        startedAt: Date.now(),
        warm: Boolean(leaving?.playing && !leaving.pauseSent),
      };
      this.audio.loop = true;
      this.audio.src = silence();
      const ahead = this.prestarted?.id === this.remote.id && Date.now() - this.prestarted.sentAt < 15_000 ? this.prestarted : null;
      this.prestarted = null;
      if (resuming) {
        // After a reload Spotify is still playing it: only catch up with where it is.
        this.lastPoll = 0;
      } else if (ahead) {
        // Started a moment before your file ended: already under way.
        this.remote.offsetMs = Math.max(0, Date.now() - (ahead.sentAt + this.startLatency('cold')));
        this.remote.sentAt = ahead.sentAt;
        void this.startRemote(t.title, 0, true, true);
      } else if (play) void this.startRemote(t.title, fromMs);
    }
    this.describe(t);
    this.broadcast();
    if (play) void this.play();
    void this.freshen(t);
  }

  /**
   * The song as it stands now, asked for when it starts: a queue lives as
   * long as the app is open, and the song may have changed since (12 Dec:
   * Doc D's tape got its cover a minute after it was queued, and its songs
   * moved to Logic still credited as Doc D). Title, who it is by, album and
   * cover follow; a new cover goes to the album's other songs too.
   */
  private async freshen(t: LocalTrack): Promise<void> {
    try {
      const res = await fetch(`/api/play-queue?song=${encodeURIComponent(t.recordingId)}`, { credentials: 'same-origin' });
      if (!res.ok) return;
      const { queue } = (await res.json()) as { queue: LocalTrack[] };
      const now = queue.find((q) => q.recordingId === t.recordingId);
      if (!now) return;
      const changed = now.title !== t.title || now.artist !== t.artist || now.album !== t.album || (now.artKey ?? null) !== t.artKey;
      if (!changed) return;
      if (now.artKey && now.artKey !== t.artKey) {
        for (const q of this.queue) if (q !== t && t.albumId && q.albumId === t.albumId && q.artKey === t.artKey) q.artKey = now.artKey;
      }
      Object.assign(t, { title: now.title, artist: now.artist, album: now.album, artKey: now.artKey ?? t.artKey });
      if (this.queue[this.index] === t) {
        this.describe(t);
        this.broadcast();
      }
    } catch {
      // Offline: the song plays on as it was.
    }
  }

  /** The song on, for the lock screen, headphones and car. */
  private describe(t: LocalTrack): void {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artist,
      album: t.album ?? '',
      artwork: t.artKey ? [{ src: new URL(`/${t.artKey}/500.jpg`, location.href).href, sizes: '500x500', type: 'image/jpeg' }] : [],
    });
  }

  /** The engine, made at the first need (null without Web Audio). */
  private gapless(): Gapless | null {
    if (!this.engineMade) {
      this.engineMade = true;
      this.engine = Gapless.make();
      if (this.engine) {
        this.engine.onJoin = (index) => this.joined(index);
        this.engine.onEnd = () => this.web && this.finished();
      }
    }
    return this.engine;
  }

  /** Seconds into your file playing (the engine's, or the element's). */
  /** Whether the next song may start downloading: this one is decoded, or loaded on the element, or nearly over. */
  private roomForNext(): boolean {
    if (this.web) return true;
    const audio = this.audio;
    const duration = audio.duration;
    const b = audio.buffered;
    if (Number.isFinite(duration) && b.length > 0 && b.end(b.length - 1) >= duration - 1) return true;
    // Not all in yet. A computer's line carries both in the last minute and a half; a
    // phone's does not: a song under 90 s started the next whole file (37 MB) at once, and
    // the one playing, and any song tapped meanwhile, crawled in beside it (13 Dec).
    return !coarse() && (!Number.isFinite(duration) || duration - audio.currentTime < 90);
  }

  private fileTime(): number {
    return this.web && this.engine ? this.engine.position() : this.audio.currentTime;
  }

  private fileDuration(): number {
    return this.web && this.engine ? this.engine.duration() : this.audio.duration;
  }

  /** Silence looping on the element under the engine's song (left as it is if it already is). */
  private silenceUnder(): void {
    const quiet = silence();
    if (this.audio.getAttribute('src') !== quiet) this.audio.src = quiet;
    this.audio.loop = true;
  }

  /**
   * The element's song nearly over and the next decoded: the next set going
   * on the engine for the moment it ends. The first join of a Play that
   * began on the element; close, though not to the sample (the element's
   * clock is not the engine's). Every join after is from the engine.
   */
  private arm(): void {
    const a = this.audio;
    const engine = this.engine;
    if (this.armed || !engine || a.paused || a.loop || !Number.isFinite(a.duration) || screenOff()) return;
    const left = a.duration - a.currentTime;
    if (left > 3 || left < 0.05 || engine.ctx.state !== 'running') return;
    const at = this.upcoming();
    const t = at === null ? null : this.queue[at];
    const file = t ? this.fileFor(t) : null;
    if (at === null || !file || !engine.buffer(file)) return;
    if (engine.start(file, at, 0, albumLevel(this.queue, at), engine.ctx.currentTime + left)) this.armed = { index: at, fileId: file };
  }

  private disarm(): void {
    if (!this.armed) return;
    this.armed = null;
    this.engine?.stop();
  }

  /** The element's song ended with the next already playing on the engine: that is the song on now. */
  private adopt(): void {
    const armed = this.armed!;
    this.armed = null;
    this.joined(armed.index, true);
  }

  /** The engine moved on to the song joined on (or adopted from the element): the queue follows, the sound untouched. */
  private joined(index: number, fromElement = false): void {
    this.hear();
    this.report();
    this.turn++;
    this.preparedFor = null;
    this.clearTimers();
    this.index = index;
    const t = this.queue[index]!;
    this.web = { fileId: this.engine?.current?.fileId ?? this.fileFor(t) ?? '' };
    if (fromElement) {
      this.spareFor = null;
      this.silenceUnder();
      void this.audio.play().catch(() => {});
    }
    this.listen = { recordingId: t.recordingId, startedAt: new Date().toISOString(), heardMs: 0, lastAt: performance.now() };
    this.describe(t);
    this.broadcast();
    this.prepareNext();
    this.schedule();
  }

  /** The song after this one, joined on (or let go, when that changed). */
  private rejoin(): void {
    const engine = this.engine;
    if (!engine || !this.web) return;
    const next = this.upcoming();
    const t = next === null ? null : this.queue[next];
    const file = t ? this.fileFor(t) : null;
    if (next === null || !file || !engine.buffer(file)) return engine.unjoin();
    engine.join(file, next, albumLevel(this.queue, next));
  }

  /**
   * A phone that stopped the audio clock (screen off, a call) is asked to
   * start it again; one that will not have it, a few seconds on, hears the
   * song from the element instead, from where it was.
   */
  private watch(): void {
    const engine = this.engine;
    if (!this.web || !engine || this.audio.paused || engine.ctx.state === 'running') {
      this.stalled = 0;
      return;
    }
    void engine.resume().catch(() => {});
    if (++this.stalled < 3) return;
    this.stalled = 0;
    const at = engine.position();
    const fileId = this.web.fileId;
    engine.stop();
    this.web = null;
    const audio = this.audio;
    audio.loop = false;
    audio.src = `/audio/${fileId}`;
    audio.volume = albumLevel(this.queue, this.index);
    audio.addEventListener('loadedmetadata', () => (audio.currentTime = at), { once: true });
    void this.play();
  }

  /**
   * The screen going off on a phone: the song on the engine goes over to the
   * spare <audio> element at the same moment (quiet until it plays, then the
   * engine stops), and the rest plays from elements until the screen is on.
   * Done while the page still runs; Android stops the engine's clock after.
   */
  private handOver(): void {
    const engine = this.engine;
    if (!this.web || !engine || this.audio.paused) return;
    const fileId = this.web.fileId;
    const turn = this.turn;
    const level = albumLevel(this.queue, this.index);
    const spare = this.spare;
    this.disarm();
    this.preparedFor = null;
    this.spareFor = null;
    // The spare is this song's until it plays: the next is not loaded onto it meanwhile.
    this.handing = true;
    spare.loop = false;
    spare.volume = 0;
    spare.src = `/audio/${fileId}`;
    const asked = performance.now();
    const from = engine.position();
    spare.addEventListener('loadedmetadata', () => {
      spare.currentTime = from + (performance.now() - asked) / 1000;
      void spare.play().catch(() => {});
    }, { once: true });
    spare.addEventListener('playing', () => {
      this.handing = false;
      if (this.turn !== turn || this.web?.fileId !== fileId) {
        spare.pause();
        return;
      }
      engine.stop();
      engine.keepOnly([]);
      this.web = null;
      const was = this.audio;
      this.audio = spare;
      this.spare = was;
      spare.volume = level;
      was.pause();
      was.removeAttribute('src');
      was.load();
      this.spareFor = null;
      this.schedule();
      this.broadcast();
    }, { once: true });
    // A file that never plays (offline): the engine plays on, and the spare is free again.
    setTimeout(() => (this.handing = false), 15_000);
  }

  /** A song going over from the engine to the spare element (handOver). */
  private handing = false;

  async play(): Promise<void> {
    try {
      if (this.web) await this.engine?.resume().catch(() => {});
      await this.audio.play();
      this.problem = null;
      this.waitingForTap = 0;
    } catch {
      // A browser may want a tap first.
      this.problem = 'Tap play to start.';
    }
    this.broadcast();
  }

  /** The next in play order (round to the first after the last). */
  next(): void {
    const at = this.order.indexOf(this.index);
    this.go(this.order[(at + 1) % this.order.length] ?? 0, true);
  }

  previous(): void {
    if ((this.remote ? this.remotePosition() / 1000 : this.fileTime()) > 3) this.seekTo(0);
    else {
      const at = this.order.indexOf(this.index);
      this.go(this.order[(at - 1 + this.order.length) % this.order.length] ?? 0, true);
    }
  }

  /** Shuffled from this song on (it stays playing, the rest in a new order), or back to the listed order. */
  setShuffle(on: boolean): void {
    this.shuffle = on;
    this.order = on ? shuffled(this.queue.length, this.index) : this.queue.map((_, i) => i);
    this.followOrder();
    this.broadcast();
  }

  setRepeat(mode: Repeat): void {
    this.repeat = mode;
    this.followOrder();
    this.broadcast();
  }

  /** What plays next changed: the song joined on, or set going, follows. */
  private followOrder(): void {
    if (this.armed && this.armed.index !== this.upcoming()) this.disarm();
    this.preparedFor = null;
    this.rejoin();
    this.schedule();
  }

  command(m: LocalMessage): void {
    if (m.type === 'hello') return this.broadcast();
    if (m.type !== 'command' || this.queue.length === 0) return;
    if (m.cmd === 'toggle') this.audio.paused ? void this.play() : this.audio.pause();
    else if (m.cmd === 'play') void this.play();
    else if (m.cmd === 'pause') this.audio.pause();
    else if (m.cmd === 'next') this.next();
    else if (m.cmd === 'previous') this.previous();
    else if (m.cmd === 'seek') this.seekTo(m.ms);
    else if (m.cmd === 'jump') this.go(m.index, true);
    else if (m.cmd === 'shuffle') this.setShuffle(m.on);
    else if (m.cmd === 'repeat') this.setRepeat(m.mode);
  }

  state(): LocalState | null {
    const t = this.queue[this.index];
    if (!t) return null;
    const a = this.audio;
    const duration = this.fileDuration();
    return {
      recordingId: t.recordingId,
      title: t.title,
      artist: t.artist,
      album: t.album,
      albumId: t.albumId,
      artKey: t.artKey,
      art: t.artKey ? `/${t.artKey}/250.jpg` : null,
      playing: this.remote ? this.remote.playing : !a.paused,
      positionMs: this.remote ? this.remotePosition() : Math.round(this.fileTime() * 1000),
      durationMs: this.remote
        ? this.remote.durationMs || (t.lengthMs ?? 0)
        : Number.isFinite(duration) && duration > 0
          ? Math.round(duration * 1000)
          : (t.lengthMs ?? 0),
      source: this.remote ? 'spotify' : 'file',
      index: this.index,
      queue: this.queue.map((q) => ({ recordingId: q.recordingId, title: q.title })),
      shuffle: this.shuffle,
      repeat: this.repeat,
      problem: this.problem,
    };
  }

  /** The end of a song (your file's, or by the clock a Spotify song's): what follows, by order and repeat. */
  finished(): void {
    const at = this.order.indexOf(this.index);
    if (this.repeat === 'one') {
      if (this.remote || this.web) return this.go(this.index, true);
      // Heard through: a listen of its own, then from the top.
      this.hear();
      this.report();
      this.listen = { recordingId: this.queue[this.index]!.recordingId, startedAt: null, heardMs: 0, lastAt: null };
      this.audio.currentTime = 0;
      void this.play();
    } else if (at < this.order.length - 1) this.go(this.order[at + 1]!, true);
    else if (this.repeat === 'all') {
      if (this.shuffle) this.order = shuffled(this.queue.length, null);
      this.go(this.order[0]!, true);
    } else {
      // The last song: its listen now, nothing follows to send it.
      if (this.remote) {
        this.remote.offsetMs = this.remote.durationMs;
        this.remote.playing = false;
        this.audio.pause();
      }
      if (this.web) this.audio.pause();
      this.hear();
      this.report();
      this.broadcast();
    }
  }

  seekTo(ms: number): void {
    const to = Math.max(0, Math.round(ms));
    if (this.remote) {
      this.remote.offsetMs = to;
      this.remote.at = Date.now();
      void this.sendSpotify({ action: 'seek', positionMs: to });
      this.schedule();
      this.broadcast();
    } else if (this.web && this.engine) {
      this.hear();
      // Started again from there (the clock stays stopped if paused), and the next joined on again.
      this.engine.start(this.web.fileId, this.index, to / 1000, albumLevel(this.queue, this.index));
      if (this.listen) this.listen.lastAt = this.audio.paused ? null : performance.now();
      this.rejoin();
      this.schedule();
      this.broadcast();
    } else {
      this.disarm();
      this.audio.currentTime = to / 1000;
    }
  }

  /** Where the Spotify song is by this clock. */
  private remotePosition(now = Date.now()): number {
    const r = this.remote;
    if (!r) return 0;
    const ms = r.offsetMs + (r.playing ? now - r.at : 0);
    return Math.max(0, r.durationMs ? Math.min(ms, r.durationMs) : ms);
  }

  private tickRemote(): void {
    const r = this.remote;
    if (!r) return;
    const now = Date.now();
    // The timers (schedule()) end it on time; this only if they were held up.
    if (r.playing && r.durationMs && r.offsetMs + (now - r.at) >= r.durationMs + 1500) return this.finished();
    if (now - r.startedAt > 3000) this.prepareNext();
    if ('mediaSession' in navigator && r.durationMs && 'setPositionState' in navigator.mediaSession) {
      try {
        navigator.mediaSession.setPositionState({ duration: r.durationMs / 1000, position: this.remotePosition(now) / 1000, playbackRate: 1 });
      } catch {}
    }
    // Spotify asked every ten seconds: the song's true length and place, and whether it was
    // paused or skipped on Spotify itself.
    if (now - this.lastPoll > 10_000) {
      this.lastPoll = now;
      void this.pollSpotify(r);
    }
  }

  private async pollSpotify(r: NonNullable<LocalPlayer['remote']>): Promise<void> {
    const sent = performance.now();
    const res = await fetch('/api/write/player', { headers: { accept: 'application/json' } }).catch(() => null);
    if (!res?.ok || this.remote !== r) return;
    const state = (await res.json().catch(() => null)) as {
      playing: boolean;
      progressMs: number;
      track: { spotifyId: string; durationMs: number } | null;
    } | null;
    if (this.remote !== r) return;
    const at = Date.now() - (performance.now() - sent) / 2;
    if (state?.track?.spotifyId === r.id) {
      r.durationMs = state.track.durationMs || r.durationMs;
      r.offsetMs = state.progressMs;
      r.at = at;
      // Paused on Spotify itself (its app, a speaker): paused here too.
      if (r.playing && !state.playing && state.progressMs < r.durationMs - 1500) {
        r.playing = false;
        this.audio.pause();
      } else if (!r.playing && state.playing) {
        r.playing = true;
        void this.audio.play().catch(() => {});
      }
      this.schedule();
      this.broadcast();
    } else if (r.playing && Date.now() - r.startedAt > 8000) {
      // Spotify has moved on from it. Near its end (within a poll of it), Spotify's own autoplay
      // took over after it ended: on with the queue. Well before, he chose something else on
      // Spotify itself: the queue stops here and leaves Spotify alone (it pulled him back to
      // the last album played, 14 Dec), no pause sent.
      const left = (r.durationMs || Infinity) - this.remotePosition();
      if (left < 15_000) this.finished();
      else {
        r.playing = false;
        this.audio.pause();
      }
    }
  }

  /**
   * Has Spotify play the song, and makes sure it did: Spotify takes a start
   * for a device that has gone to sleep and plays nothing (17 Nov: a
   * playlist was silence with nothing on Spotify), so a few seconds on it is
   * asked what is playing, and the start is tried once more if it is not this.
   */
  private async startRemote(title: string, fromMs: number, retry = true, sent = false): Promise<void> {
    const r = this.remote;
    if (!r) return;
    if (!sent) {
      r.sentAt = Date.now();
      const answer = await this.sendSpotify({ action: 'start', track: r.id, alone: true });
      if (this.remote !== r) return;
      if (!answer.ok) return this.remoteFailed(title, answer.reason, answer.error);
      // Counted from when Spotify took it.
      r.at = Date.now();
      r.offsetMs = fromMs;
      if (fromMs > 1000) void this.sendSpotify({ action: 'seek', positionMs: Math.round(fromMs) });
    }
    this.schedule();
    await new Promise((resolve) => setTimeout(resolve, 4000));
    if (this.remote !== r || !r.playing) return;
    const asked = performance.now();
    const res = await fetch('/api/write/player', { headers: { accept: 'application/json' } }).catch(() => null);
    const now = res?.ok
      ? ((await res.json().catch(() => null)) as { track?: { spotifyId?: string } | null; progressMs?: number; playing?: boolean } | null)
      : null;
    if (this.remote !== r) return;
    if (now?.track?.spotifyId === r.id) {
      this.remoteFailures = 0;
      this.waitingForSpotify = null;
      this.lastPoll = Date.now();
      if (now.playing && typeof now.progressMs === 'number') {
        // Where Spotify truly is: the clock set by it, and how long the start took to be heard, learnt.
        const at = Date.now() - (performance.now() - asked) / 2;
        const heardFrom = at - now.progressMs;
        if (r.sentAt && fromMs < 1000) {
          const took = heardFrom - r.sentAt;
          if (took > 150 && took < 8000) {
            const kind: keyof Starts = r.warm ? 'warm' : 'cold';
            this.starts[kind] = [...this.starts[kind], Math.round(took)].slice(-STARTS_KEPT);
            this.keepHabits();
          }
        }
        r.offsetMs = now.progressMs;
        r.at = at;
        this.schedule();
      }
      return;
    }
    if (retry) return this.startRemote(title, fromMs, false);
    this.remoteFailed(title, 'no-device', null);
  }

  /** The Spotify song waiting for Spotify to be opened somewhere: tried again on coming back to the site soon after. */
  waitingForSpotify: string | null = null;
  private waitingSince = 0;

  /**
   * Spotify would not play it. With nowhere to play (the app not open on any
   * device), skipping on would only skip everything: the queue waits on this
   * song, says so, and starts it when the site is looked at again (after
   * Spotify has been opened). Otherwise it is said and the queue moves on,
   * stopping after three in a row.
   */
  private remoteFailed(title: string, reason: string | null, error: string | null): void {
    const r = this.remote;
    // A song you have the file of: it carries on from the file, where Spotify would have been, and
    // the rest of this queue plays from files too (Spotify asked again only on the next Play).
    const t = this.queue[this.index];
    if (r && t?.fileId && !this.spotifyOff) {
      this.spotifyOff = true;
      this.problem = null;
      this.go(this.index, true, r.offsetMs);
      return;
    }
    if (reason === 'no-device' || reason === 'premium' || reason === 'scope') {
      this.problem =
        reason === 'no-device' ? 'Open Spotify on this phone to play its songs; the music carries on when you come back.' : (error ?? 'Spotify would not play.');
      this.waitingForSpotify = reason === 'no-device' ? (r?.id ?? null) : null;
      this.waitingSince = Date.now();
      if (r) {
        r.playing = false;
        this.audio.pause();
      }
      this.broadcast();
      return;
    }
    this.remoteFailures++;
    this.problem = `Spotify would not play “${title}”.`;
    this.broadcast();
    if (this.remoteFailures < 3) setTimeout(() => this.next(), 1500);
    else if (r) {
      r.playing = false;
      this.audio.pause();
    }
  }

  /** Back on the site after opening Spotify: the waiting song starts. */
  retrySpotify(): void {
    const r = this.remote;
    if (!r || !this.waitingForSpotify || this.waitingForSpotify !== r.id) return;
    this.waitingForSpotify = null;
    // Hours later, coming back to the tab is not asking for music.
    if (Date.now() - this.waitingSince > SPOTIFY_STALE_MS) return;
    this.problem = null;
    r.playing = true;
    r.at = Date.now();
    void this.audio.play().catch(() => {});
    void this.startRemote(this.queue[this.index]?.title ?? '', r.offsetMs);
  }

  private keepHabits(): void {
    keepSpotifyHabits({ latency: { start: this.latency.start! }, device: this.device, starts: this.starts });
  }

  /** A command to Spotify (api/write/player): whether it took it, and why not if not. */
  private async sendSpotify(body: Record<string, unknown>): Promise<{ ok: boolean; reason: string | null; error: string | null }> {
    const action = String(body.action);
    const sent = performance.now();
    // A start goes straight to the device the last one played on (the server looks it up otherwise).
    const send = action === 'start' && this.device ? { ...body, device: this.device } : body;
    const res = await fetch('/api/write/player', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(send),
    }).catch(() => null);
    if (res?.ok) {
      const took = performance.now() - sent;
      if (action === 'start') {
        // A start's timing is learnt from when it was heard (startRemote); here, only where it went.
        const answer = (await res.json().catch(() => null)) as { device?: string | null } | null;
        if (answer?.device && answer.device !== this.device) {
          this.device = answer.device;
          this.keepHabits();
        }
      } else {
        // Spotify acts about when the site hears back: learnt per kind of command, steadily.
        const was = this.latency[action] ?? took;
        this.latency[action] = Math.round(Math.min(3000, Math.max(150, was * 0.6 + took * 0.4)));
      }
      return { ok: true, reason: null, error: null };
    }
    // The device remembered has gone (Spotify closed there): looked up afresh next time.
    if (action === 'start') this.device = null;
    const data = (await res?.json().catch(() => null)) as { reason?: string; error?: string } | null;
    return { ok: false, reason: data?.reason ?? null, error: data?.error ?? null };
  }

  /** The place in the queue that plays next by order and repeat, or null for none (or this one again). */
  private upcoming(): number | null {
    if (this.repeat === 'one' || this.queue.length === 0) return null;
    const at = this.order.indexOf(this.index);
    if (at < this.order.length - 1) return this.order[at + 1] ?? null;
    return this.repeat === 'all' && !this.shuffle ? (this.order[0] ?? null) : null;
  }

  /**
   * The next of your files, made ready while this song plays: decoded on the
   * engine and joined on, to the sample; or, too long for memory (or where it
   * would not decode), loading on the spare element as before.
   */
  private prepareNext(): void {
    const next = this.upcoming();
    const t = next === null ? null : this.queue[next];
    const file = t ? this.fileFor(t) : null;
    if (!file) return this.rejoin();
    const engine = this.engine;
    if (engine && engine.fits(t!.lengthMs) && !screenOff()) {
      const key = `${next}:${file}`;
      if (this.preparedFor === key) return;
      this.preparedFor = key;
      const now = this.queue[this.index];
      engine.keepOnly([now ? this.fileFor(now) : null, file]);
      void engine.load(file).then((buffer) => {
        if (this.preparedFor !== key) return;
        if (buffer) this.rejoin();
        else this.spareLoad(file);
      });
      return;
    }
    this.spareLoad(file);
  }

  private spareLoad(file: string): void {
    if (this.spareFor === file || this.handing) return;
    this.spareFor = file;
    this.spare.loop = false;
    this.spare.preload = 'auto';
    this.spare.src = `/audio/${file}`;
    this.spare.load();
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  /**
   * Times the change to what follows wherever Spotify is involved, by how
   * long Spotify takes to act (learnt from its answers):
   *  - a Spotify song before one of yours: Spotify is told to stop just
   *    before the end, and yours starts as it does (checking once a second,
   *    Spotify was a moment late and began the song again, 17 Nov);
   *  - a Spotify song before another: the next is started just before the end;
   *  - one of yours before a Spotify song: that song is started just before
   *    yours ends, so it begins as yours stops.
   */
  private schedule(): void {
    this.clearTimers();
    const later = (ms: number, run: () => void) => this.timers.push(setTimeout(run, Math.max(0, ms)));
    const nextAt = this.upcoming();
    const next = nextAt === null ? null : this.queue[nextAt];
    const r = this.remote;
    if (r) {
      if (!r.playing || !r.durationMs) return;
      const left = r.durationMs - this.remotePosition();
      if (this.repeat === 'one' || (next && !this.fileFor(next))) {
        later(left - this.startLatency('warm'), () => this.remote === r && this.finished());
      } else {
        later(left - this.latency.pause! - 100, () => {
          if (this.remote !== r || !r.playing) return;
          r.pauseSent = true;
          void this.sendSpotify({ action: 'pause' });
        });
        later(left - 60, () => this.remote === r && this.finished());
      }
      return;
    }
    const duration = this.fileDuration();
    if (this.audio.paused || !Number.isFinite(duration) || !next || this.fileFor(next) || !next.spotifyId) return;
    const left = (duration - this.fileTime()) * 1000;
    const id = next.spotifyId;
    const turn = this.turn;
    later(left - this.startLatency('cold'), () => {
      if (this.remote || this.turn !== turn || this.audio.paused) return;
      this.prestarted = { id, sentAt: Date.now() };
      void this.sendSpotify({ action: 'start', track: id, alone: true }).then((answer) => {
        // Refused: the song is tried again in the ordinary way when yours ends.
        if (!answer.ok && this.prestarted?.id === id) this.prestarted = null;
      });
    });
  }

  broadcast(): void {
    const state = this.state();
    if (!state) return;
    // Heard by every other channel of the name, this window's own pages included.
    this.channel?.postMessage({ type: 'state', state } satisfies LocalMessage);
    this.keep();
  }

  // Each listen logged like any other play (api/write/audio/played): sent when the song
  // ends or changes, or the shell is left. Heard offline, they wait on this device.

  private hear(): void {
    const l = this.listen;
    if (!l) return;
    const now = performance.now();
    // Time heard while playing, a second at most between updates (a seek is not listening).
    if (l.lastAt !== null && !this.audio.paused) l.heardMs += Math.min(1000, now - l.lastAt);
    l.lastAt = this.audio.paused ? null : now;
  }

  private report(beacon = false): void {
    const l = this.listen;
    if (!l?.startedAt || l.heardMs < 1000) return;
    const body = JSON.stringify({ recordingId: l.recordingId, playedAt: l.startedAt, msPlayed: Math.round(l.heardMs) });
    this.listen = null;
    if (!navigator.onLine) return hold(body);
    if (beacon && navigator.sendBeacon) navigator.sendBeacon('/api/write/audio/played', new Blob([body], { type: 'application/json' }));
    else
      void fetch('/api/write/audio/played', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true })
        .then((res) => !res.ok && res.status >= 500 && hold(body))
        .catch(() => hold(body));
  }

  private async sendHeld(): Promise<void> {
    const waiting = held();
    if (!waiting.length || !navigator.onLine) return;
    const left: string[] = [];
    for (const body of waiting) {
      const res = await fetch('/api/write/audio/played', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => null);
      if (!res || res.status >= 500) left.push(body);
    }
    try {
      localStorage.setItem(HELD, JSON.stringify(left));
    } catch {}
  }
}

// v2: a device remembered by v1 may be the living room TV (11 Dec), so v1's is forgotten.
const HABITS = 'local-player:spotify:v2';

/** Recent starts' times to be heard, warm and cold (LocalPlayer.starts). */
export interface Starts {
  warm: number[];
  cold: number[];
}

/** How many recent starts of each kind are kept. */
const STARTS_KEPT = 7;

/** The middle value (the mean of the two middle ones for an even count). */
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

type Habits = { latency: Record<string, number>; device: string | null; starts: Starts };

/** What this device has learnt about Spotify: how long a start takes to be heard, and where it plays. */
function spotifyHabits(): Habits {
  try {
    const saved = JSON.parse(localStorage.getItem(HABITS) ?? 'null') as Partial<Habits> | null;
    const start = saved?.latency?.start;
    const ok = (list: unknown) => (Array.isArray(list) ? list.filter((n): n is number => typeof n === 'number' && n > 150 && n < 8000).slice(-STARTS_KEPT) : []);
    return {
      latency: typeof start === 'number' && start > 150 && start < 8000 ? { start } : {},
      device: saved?.device ?? null,
      starts: { warm: ok(saved?.starts?.warm), cold: ok(saved?.starts?.cold) },
    };
  } catch {
    return { latency: {}, device: null, starts: { warm: [], cold: [] } };
  }
}

function keepSpotifyHabits(habits: Habits): void {
  try {
    localStorage.setItem(HABITS, JSON.stringify(habits));
  } catch {}
}

let silenceUrl: string | null = null;

/**
 * Ten seconds of silence, looped while Spotify plays a song of the queue.
 * Long enough that a phone gives it a media notification (one under five
 * seconds gets none), which is what keeps the page running with the screen off.
 */
function silence(): string {
  if (silenceUrl) return silenceUrl;
  const rate = 8000;
  const samples = rate * 10;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  text(36, 'data');
  view.setUint32(40, samples, true);
  bytes.fill(128, 44);
  silenceUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  return silenceUrl;
}

/** The places 0..n-1 in a random order, `first` (the song on now) leading when given. */
export function shuffled(n: number, first: number | null): number[] {
  const rest = Array.from({ length: n }, (_, i) => i).filter((i) => i !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j]!, rest[i]!];
  }
  return first === null ? rest : [first, ...rest];
}

function held(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HELD) || '[]') as string[];
  } catch {
    return [];
  }
}

function hold(body: string): void {
  try {
    localStorage.setItem(HELD, JSON.stringify([...held(), body].slice(-500)));
  } catch {}
}

/**
 * The player of the shell this page is framed in, if it is. A shell made
 * by something else (an upload, background-uploads.ts) has no player yet:
 * one is made there, so the music lives in the shell too, never in a frame
 * inside the frame.
 */
export function framedHost(): LocalPlayer | null {
  try {
    if (!window.top || window.top === window) return null;
    return window.top.__localPlayer ?? (shellAbove() ? (window.top.__makeLocalPlayer?.() ?? null) : null);
  } catch {
    return null;
  }
}

/** The player in this window, made if there is none yet. */
export function hostPlayer(): LocalPlayer {
  if (window.__localPlayer) return window.__localPlayer;
  const audio = document.createElement('audio');
  audio.preload = 'auto';
  audio.hidden = true;
  document.body.appendChild(audio);
  window.__localPlayer = new LocalPlayer(audio);
  return window.__localPlayer;
}

/**
 * Play (?album, ?track or ?playlist) from your own files: in the shell this
 * page is framed in, or here, making this page the shell. Returns false
 * when there is nothing uploaded to play, so the caller can go to /play,
 * which says so.
 */
export async function startLocal(params: URLSearchParams): Promise<boolean> {
  const framed = framedHost();
  const player = framed ?? hostPlayer();
  player.prime();
  try {
    const res = await fetch(`/api/play-queue?${params}`, { headers: { accept: 'application/json' } });
    const data = (await res.json()) as { queue?: LocalTrack[]; start?: number; prefer?: PlayPrefer };
    if (!res.ok || !data.queue?.length) return false;
    player.load(data.queue, data.start ?? 0, true, data.prefer);
  } catch {
    return false;
  }
  if (!framed && !location.pathname.startsWith('/play')) becomeShell();
  return true;
}

/**
 * Every Play link (to /play) starts the music here, rather than opening the
 * player page; and in the shell's frame, links to other sites open in a new
 * tab, as leaving the frame for them would stop the music. Once per page.
 */
export function wirePlayLinks(): void {
  // A reload left the music waiting for a tap (a browser that will not start it alone): this one.
  // A tap in the frame counts for the shell around it too.
  for (const type of ['pointerdown', 'keydown'] as const) {
    document.addEventListener(type, () => (framedHost() ?? window.__localPlayer)?.tapped(), { capture: true });
  }
  // In the shell's frame, F5 or Ctrl+R reloads this page only, and the music carries on.
  document.addEventListener('keydown', (event) => {
    if (!isReloadKey(event) || !framedHost()) return;
    event.preventDefault();
    location.reload();
  });
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!link) return;
    const url = new URL(link.href, location.href);
    if (url.origin === location.origin && url.pathname === '/play' && url.search) {
      event.preventDefault();
      void startLocal(url.searchParams).then((ok) => !ok && location.assign(url.href));
      return;
    }
    if (url.origin !== location.origin && framedHost() && (!link.target || link.target === '_self')) link.target = '_blank';
  });
}

function isReloadKey(event: KeyboardEvent): boolean {
  return event.key === 'F5' || ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'r');
}

/**
 * After a reload (or the shell left and come back to in this tab): the
 * shell again, carrying on from where the music was. A song left playing
 * plays on (a phone with the site installed as an app allows it; else the
 * mini player shows it paused, a tap away); one left paused waits paused.
 */
export function resumeAfterReload(): void {
  if (window.top !== window || window.__localPlayer || location.pathname.startsWith('/play')) return;
  let saved: Resume | null = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(RESUME) || 'null') as Resume | null;
  } catch {}
  if (!saved?.queue?.length) return;
  if (Date.now() - saved.at > (saved.playing ? RESUME_PLAYING_MS : RESUME_PAUSED_MS)) {
    try {
      sessionStorage.removeItem(RESUME);
    } catch {}
    return;
  }
  hostPlayer().resume(saved);
  becomeShell();
}

// A frame below can ask this window for a player (framedHost), when this window is the shell.
if (typeof window !== 'undefined') window.__makeLocalPlayer = hostPlayer;
