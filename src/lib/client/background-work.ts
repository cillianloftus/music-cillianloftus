/**
 * Downloading your files onto this device, and levelling them, carrying on
 * whatever page is open. Asked for on Files; shown on every page
 * (UploadTray.astro).
 *
 * Downloads are a list kept on the device (download-queue.ts), so nothing
 * is lost when a page, the tab or the browser closes: the next page opened
 * takes it up. How each is fetched:
 *  - On Android, by the browser itself (Background Fetch), in batches: they
 *    go on with the site closed or the phone locked, and the service worker
 *    files them. Chrome has talked of removing it, so it is only a help: not
 *    there, refused or stuck, the next way is used.
 *  - Otherwise by this code, running in the shell (shell.ts), which outlives
 *    the pages in its frame, as uploads do.
 *  - With no folder to write to, as the browser's ordinary downloads.
 *
 * Levelling decodes audio, which only an open page can do: it goes on
 * around the site, and stops with the tab. Each song done is saved.
 */

import { afterFailure, batches, canWrite, CHUNKS, drop, enqueue, mayHaveQueue, put, queued, remembered, rememberAll, savedFolder, writeInto, type Folder, type Queued, type Wanted } from './download-queue';
import { levelFiles, type ToLevel } from './level-files';
import { becomeShell, shellAbove } from './shell';

export const WORK_CHANNEL = 'background-work';
export const DOWNLOAD_CACHE = 'downloads-v1';

export type Lane = 'download' | 'level';
export interface WorkState {
  kind: Lane;
  done: number;
  total: number;
  /** 0 to 1, by size for downloads. */
  share: number;
  finished: boolean;
  message: string;
  error: boolean;
  at: number;
}
export type WorkMessage =
  | WorkState
  /** These songs are on this device now. */
  | { kind: 'saved'; ids: string[] }
  | { kind: 'levelled'; id: string }
  /** The list of downloads changed (also from the service worker). */
  | { kind: 'queue' }
  | { kind: 'stop'; lane: Lane };

type LevelFile = ToLevel & { title: string };

interface BackgroundFetchRegistration extends EventTarget {
  id: string;
  downloaded: number;
  result: '' | 'success' | 'failure';
  abort(): Promise<boolean>;
}
interface BackgroundFetchManager {
  fetch(id: string, requests: string[], options: object): Promise<BackgroundFetchRegistration>;
  get(id: string): Promise<BackgroundFetchRegistration | undefined>;
  getIds(): Promise<string[]>;
}

declare global {
  interface Window {
    __work?: Work;
    __makeWork?: () => Work;
  }
}

const address = (id: string) => `/audio/${encodeURIComponent(id)}?download`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The song itself, not an error or a sign-in page in its place. */
const isSong = (r: Response) => r.ok && !r.redirected && r.body !== null && !(r.headers.get('content-type') ?? '').includes('text/html');

class Work {
  states: Partial<Record<Lane, WorkState>> = {};
  private channel = new BroadcastChannel(WORK_CHANNEL);
  private downloading = false;
  private stopDownload = new AbortController();
  private levelQueue: LevelFile[] = [];
  private levelling: AbortController | null = null;
  /** The browser's background downloads; null where there are none to count on. */
  private manager: BackgroundFetchManager | null | undefined;
  /** It refused one or got stuck: the rest are fetched here. */
  private refused = false;

  constructor() {
    this.channel.addEventListener('message', (event) => {
      const m = event.data as WorkMessage;
      if (m.kind === 'stop') void this.stop(m.lane);
    });
  }

  private tell(message: WorkMessage): void {
    this.channel.postMessage(message);
  }

  private post(kind: Lane, state: Omit<WorkState, 'kind' | 'at'>): void {
    this.states[kind] = { ...state, kind, at: Date.now() };
    this.tell(this.states[kind]);
  }

  async stop(lane: Lane): Promise<void> {
    if (lane === 'level') {
      this.levelQueue = [];
      this.levelling?.abort();
      return;
    }
    // Off the list before the browser is told, so the worker sees nothing left to file.
    const gone = (await queued()).filter((q) => q.state === 'waiting' || q.state === 'sent');
    await drop(gone.map((q) => q.id));
    this.stopDownload.abort();
    const manager = await this.background();
    for (const chunk of new Set(gone.map((q) => q.chunk))) if (chunk) await (await manager?.get(chunk).catch(() => undefined))?.abort().catch(() => false);
    this.tell({ kind: 'queue' });
  }

  /** Works through the downloads, unless this or another tab is at it. `asked`: just now, by a tap. */
  async download(asked: boolean): Promise<void> {
    if (this.downloading) return;
    this.downloading = true;
    try {
      // Another tab at it reads the same list, so takes in what was added; if it was just ending, this one goes.
      for (let i = 0; i < (asked ? 4 : 1); i++) {
        if (i) await pause(1500);
        const ran = await navigator.locks.request('downloads', { ifAvailable: true }, async (lock) => {
          if (lock) await this.workThrough(asked);
          return lock !== null;
        });
        if (ran) break;
      }
    } finally {
      this.downloading = false;
    }
  }

  private async workThrough(asked: boolean): Promise<void> {
    this.stopDownload = new AbortController();
    const signal = this.stopDownload.signal;
    const toFolder = 'showDirectoryPicker' in window;
    /** Everything met on the list this time, and what became of it. */
    const sizes = new Map<string, number>();
    const saved = new Set<string>();
    const failed = new Set<string>();
    const missingSince = new Map<string, number>();
    let moved = { bytes: -1, at: Date.now() };
    let blocked = false;

    const progress = (now: string, bytesNow = 0) => {
      const total = [...sizes.values()].reduce((a, b) => a + b, 0) || 1;
      const done = [...saved, ...failed].reduce((n, id) => n + (sizes.get(id) ?? 0), 0);
      this.post('download', { done: saved.size, total: sizes.size, share: Math.min(1, (done + bytesNow) / total), finished: false, message: now, error: false });
    };
    const note = async (ids: string[]) => {
      rememberAll([...remembered(), ...ids]);
      await drop(ids);
      for (const id of ids) saved.add(id);
      this.tell({ kind: 'saved', ids });
    };

    while (!signal.aborted) {
      const all = await queued();
      const filed = all.filter((q) => q.state === 'saved');
      for (const q of all) {
        if (q.state !== 'failed') sizes.set(q.id, q.bytes);
        else if (sizes.has(q.id)) failed.add(q.id);
      }
      if (filed.length) await note(filed.map((q) => q.id));
      const sent = all.filter((q) => q.state === 'sent');
      const kept = all.filter((q) => q.state === 'kept');
      const waiting = all.filter((q) => q.state === 'waiting');
      if (sent.length + kept.length + waiting.length === 0) break;

      const folder = toFolder ? await savedFolder() : null;
      const writable = await canWrite(folder);
      if (toFolder && !writable && sent.length === 0) {
        blocked = true;
        break;
      }

      if (kept.length && writable) {
        progress('Saving to your folder');
        await this.fileKept(folder!, kept[0]!);
        continue;
      }

      const manager = toFolder ? await this.background() : null;
      const active = new Set(sent.map((q) => q.chunk!));
      if (waiting.length && manager && !this.refused && writable && active.size < CHUNKS && (await this.send(manager, waiting, CHUNKS - active.size))) {
        moved = { bytes: -1, at: Date.now() };
        progress('Downloading');
        continue;
      }
      if (waiting.length && (!manager || this.refused) && (writable || !toFolder)) {
        // Fetched here, so this page must outlive the one on show.
        becomeShell();
        const next = waiting[0]!;
        const at = `${next.dir[0]}, ${next.title}`;
        progress(at);
        if (writable) await this.fetchOne(folder!, next, signal, (bytes) => progress(at, bytes));
        else {
          this.browserDownload(next);
          await note([next.id]);
          // A pause between each: browsers drop downloads asked for all at once.
          await pause(1200);
        }
        continue;
      }

      // With the browser: watched until each batch has been filed by the service worker.
      let bytes = 0;
      const ids = new Set(manager ? await manager.getIds().catch(() => []) : []);
      let running = false;
      for (const chunk of active) {
        const registration = ids.has(chunk) ? await manager!.get(chunk).catch(() => undefined) : undefined;
        if (registration) {
          bytes += registration.downloaded;
          running ||= registration.result === '';
          missingSince.delete(chunk);
          continue;
        }
        bytes += sent.filter((q) => q.chunk === chunk).reduce((n, q) => n + q.bytes, 0);
        // Finished: the worker is filing it, unless it was stopped part way, when the rest goes back in line.
        const filing = !(await navigator.locks.request(`chunk:${chunk}`, { ifAvailable: true }, async (lock) => lock !== null));
        if (filing || !missingSince.has(chunk)) missingSince.set(chunk, Date.now());
        else if (Date.now() - missingSince.get(chunk)! > 15_000) await put(sent.filter((q) => q.chunk === chunk).map(afterFailure));
      }
      if (bytes !== moved.bytes || !running || !navigator.onLine || document.visibilityState !== 'visible') moved = { bytes, at: Date.now() };
      else if (Date.now() - moved.at > 45_000) {
        // Stuck with the site in front of you (paused by the browser, say): fetched here instead.
        this.refused = true;
        await put(sent.map((q) => ({ ...q, state: 'waiting' as const, chunk: null })));
        for (const chunk of active) await (await manager?.get(chunk).catch(() => undefined))?.abort().catch(() => false);
      }
      progress(navigator.onLine ? 'Downloading' : 'Waiting for a connection', bytes);
      await pause(1000);
    }

    const songs = (n: number) => `${n.toLocaleString('en-GB')} ${n === 1 ? 'song' : 'songs'}`;
    const got = toFolder ? `${songs(saved.size)} downloaded` : `${songs(saved.size)} sent to your downloads`;
    const parts = [saved.size || !failed.size ? got : '', failed.size ? `${songs(failed.size)} failed: try again on Files` : ''].filter(Boolean).join(', ');
    this.tell({ kind: 'queue' });
    // Taken up by a page opening, and nothing came of it (only ones given up on, or the folder still to be allowed): Files says so.
    if (!asked && (sizes.size === 0 || (blocked && !saved.size))) return;
    this.post('download', {
      done: saved.size,
      total: sizes.size,
      share: 1,
      finished: true,
      error: blocked || failed.size > 0,
      message: blocked ? 'Your browser wants to be asked about your music folder again. Tap Carry on, on Files.' : signal.aborted ? `Stopped. ${got}.` : `${parts}.`,
    });
  }

  /** The browser's background downloads, where they can be counted on: Android, with a worker that knows what to do with them. */
  private async background(): Promise<BackgroundFetchManager | null> {
    if (this.manager !== undefined) return this.manager;
    this.manager = null;
    if (!/Android/.test(navigator.userAgent) || !('serviceWorker' in navigator)) return null;
    const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
    const manager = (registration as unknown as { backgroundFetch?: BackgroundFetchManager } | undefined)?.backgroundFetch;
    if (!registration?.active || !manager) return null;
    // A worker from before this existed would lose what arrives.
    const knows = await new Promise<boolean>((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => resolve(true);
      setTimeout(() => resolve(false), 3000);
      registration.active!.postMessage('files-downloads', [port2]);
    });
    return (this.manager = knows ? manager : null);
  }

  /** Hands the next batches to the browser. False if it would not take one. */
  private async send(manager: BackgroundFetchManager, waiting: Queued[], room: number): Promise<boolean> {
    for (const batch of batches(waiting, room)) {
      const chunk = `files-${crypto.randomUUID()}`;
      const bytes = batch.reduce((n, q) => n + q.bytes, 0);
      try {
        // Held twice over while it is filed.
        const { quota = 0, usage = 0 } = await navigator.storage.estimate();
        if (quota - usage < bytes * 2.5) throw new Error('no room');
        await put(batch.map((q) => ({ ...q, state: 'sent' as const, chunk })));
        await manager.fetch(
          chunk,
          batch.map((q) => address(q.id)),
          {
            title: batch.length === 1 ? batch[0]!.title : `${batch.length} songs`,
            icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
            downloadTotal: bytes,
          },
        );
      } catch {
        await put(batch.map((q) => ({ ...q, state: 'waiting' as const, chunk: null })));
        this.refused = true;
        return false;
      }
    }
    this.tell({ kind: 'queue' });
    return true;
  }

  /** One the worker could not write (the folder was not open to it), from the cache to the folder. */
  private async fileKept(folder: Folder, q: Queued): Promise<void> {
    const cache = await caches.open(DOWNLOAD_CACHE);
    const response = await cache.match(address(q.id));
    try {
      if (!response?.body) throw new Error('gone');
      await writeInto(folder, q, response.body);
      await put([{ ...q, state: 'saved' }]);
      await cache.delete(address(q.id));
    } catch {
      // Tried again from the cache; given up on, or no longer there, it is fetched afresh when asked.
      const next = afterFailure(q);
      await put([response && next.state === 'waiting' ? { ...next, state: 'kept' } : next]);
      if (next.state === 'failed') await cache.delete(address(q.id));
    }
  }

  private async fetchOne(folder: Folder, q: Queued, signal: AbortSignal, got: (bytes: number) => void): Promise<void> {
    let refused = false;
    try {
      const response = await fetch(address(q.id), { signal });
      if (!isSong(response)) {
        refused = true;
        throw new Error(String(response.status));
      }
      let bytes = 0;
      let told = 0;
      const count = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          bytes += chunk.byteLength;
          if (Date.now() - told > 250) {
            told = Date.now();
            got(bytes);
          }
          out.enqueue(chunk);
        },
      });
      await writeInto(folder, q, response.body!.pipeThrough(count), signal);
      await put([{ ...q, state: 'saved' }]);
    } catch {
      if (signal.aborted) return;
      // The folder closed to us, or no network, is not the song's fault: it waits.
      if (!(await canWrite(folder))) return;
      if (!navigator.onLine) {
        await pause(3000);
        return;
      }
      await put([refused ? { ...q, state: 'failed' } : afterFailure(q)]);
      this.tell({ kind: 'queue' });
      if (!refused) await pause(1500);
    }
  }

  private browserDownload(q: Queued): void {
    const a = document.createElement('a');
    a.href = address(q.id);
    a.download = q.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async level(files: LevelFile[]): Promise<void> {
    const there = new Set(this.levelQueue.map((f) => f.id));
    this.levelQueue.push(...files.filter((f) => !there.has(f.id)));
    if (this.levelling) return;
    this.levelling = new AbortController();
    const { signal } = this.levelling;
    becomeShell();
    let saved = 0;
    let failed = 0;
    while (this.levelQueue.length && !signal.aborted) {
      const f = this.levelQueue[0]!;
      const done = saved + failed;
      const total = done + this.levelQueue.length;
      this.post('level', { done, total, share: done / total, finished: false, message: f.title, error: false });
      const one = await levelFiles([f], () => {}, { signal, levelled: () => this.tell({ kind: 'levelled', id: f.id }) });
      saved += one.saved;
      failed += one.failed;
      this.levelQueue = this.levelQueue.filter((x) => x !== f);
    }
    this.levelling = null;
    this.post('level', {
      done: saved,
      total: saved + failed,
      share: 1,
      finished: true,
      error: failed > 0,
      message: `${signal.aborted ? 'Stopped. ' : ''}${saved} levelled${failed ? `, ${failed} could not be measured: try again on Files` : ''}.`,
    });
  }
}

function work(): Work {
  return (window.__work ??= new Work());
}
if (typeof window !== 'undefined') window.__makeWork = work;

/** The one doing the work: the shell's when this page is in its frame, else this page's own. */
async function worker(): Promise<Work> {
  const top = shellAbove() as (Window & typeof globalThis) | null;
  if (!top) return work();
  if (!top.__makeWork) {
    // A shell opened by a page without this code: it is loaded in there, as background-uploads.ts does.
    const script = top.document.createElement('script');
    script.type = 'module';
    script.src = `${import.meta.url}${import.meta.url.includes('?') ? '&' : '?'}into-shell=${Date.now()}`;
    top.document.head.appendChild(script);
    for (let i = 0; i < 50 && !top.__makeWork; i++) await pause(100);
  }
  return top.__makeWork?.() ?? work();
}

/** Downloads these, after any already in line. */
export async function downloadInBackground(files: Wanted[]): Promise<void> {
  await enqueue(files);
  void (await worker()).download(true);
}

/** Takes up what an earlier page, tab or visit left in line. */
export async function resumeDownloads(asked = false): Promise<void> {
  if (mayHaveQueue()) void (await worker()).download(asked);
}

export async function levelInBackground(files: LevelFile[]): Promise<void> {
  // As text and back: the shell outlives this page and what it made.
  const plain = JSON.stringify(files.map(({ id, path, checksum, title }) => ({ id, path, checksum, title })));
  const w = await worker();
  const top = shellAbove() as (Window & typeof globalThis) | null;
  void w.level((top ?? window).JSON.parse(plain) as LevelFile[]);
}

/** How each stands now, for a page opened part way. */
export function currentWork(): WorkState[] {
  let there: Work | undefined;
  try {
    there = window.top?.__work;
  } catch {
    /* another site's frame */
  }
  return Object.values((there ?? window.__work)?.states ?? {});
}
