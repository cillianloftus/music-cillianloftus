/**
 * Uploading your files carries on while you go elsewhere on the site: the
 * upload runs in the shell (shell.ts), the top window, which stays alive
 * while pages come and go in the frame over it. Started from a page that
 * is already in the shell's frame (music playing), the files are handed up
 * to the shell; from a page on its own, that page becomes the shell.
 * Progress goes out on a BroadcastChannel for the tray on every page
 * (UploadTray.astro). Closing the tab still stops it, and asks first.
 */

import { describeUpload, uploadAudio, type LocalAudio } from '../audio-upload';
import { becomeShell, shellAbove } from './shell';

export const UPLOAD_CHANNEL = 'background-uploads';

export interface UploadState {
  label: string;
  done: number;
  total: number;
  /** Uploads waiting behind this one. */
  waiting: number;
  finished: boolean;
  message: string | null;
  error: boolean;
  /** When this was last true (ms): a page opened just after it finished still says how it went. */
  at: number;
}

declare global {
  interface Window {
    __uploads?: Uploads;
    __makeUploads?: () => Uploads;
  }
}

class Uploads {
  state: UploadState | null = null;
  private queue: { files: LocalAudio[]; label: string }[] = [];
  private running = false;
  private channel = new BroadcastChannel(UPLOAD_CHANNEL);

  constructor() {
    // Closing the tab would stop it: asked first.
    addEventListener('beforeunload', (event) => {
      if (this.running) event.preventDefault();
    });
  }

  start(files: LocalAudio[], label: string): void {
    this.queue.push({ files, label });
    if (this.running) {
      if (this.state) this.post({ ...this.state, waiting: this.queue.length });
      return;
    }
    void this.run();
  }

  private post(state: Omit<UploadState, 'at'>): void {
    this.state = { ...state, at: Date.now() };
    this.channel.postMessage(this.state);
  }

  private async run(): Promise<void> {
    this.running = true;
    while (this.queue.length) {
      const { files, label } = this.queue.shift()!;
      const base = { label, done: 0, total: files.length, waiting: this.queue.length, finished: false, message: null, error: false };
      this.post(base);
      try {
        const report = await uploadAudio(files, (done, total) => this.post({ ...base, done, total, waiting: this.queue.length }));
        this.post({ ...base, done: base.total, finished: true, message: describeUpload(report), waiting: this.queue.length });
      } catch (error) {
        this.post({ ...base, finished: true, error: true, message: error instanceof Error ? error.message : 'The audio could not be uploaded. Import the folder again to retry.' });
      }
    }
    this.running = false;
  }
}

/** This window's uploader, made if there is none yet. */
function uploads(): Uploads {
  return (window.__uploads ??= new Uploads());
}
if (typeof window !== 'undefined') window.__makeUploads = uploads;

/**
 * Uploads these files in the shell, so they carry on while you browse:
 * handed up when this page is in the shell's frame, or here, this page
 * becoming the shell.
 */
export async function uploadInBackground(files: LocalAudio[], label: string): Promise<void> {
  const top = shellAbove() as (Window & typeof globalThis) | null;
  const there = top ? (top.__makeUploads?.() ?? (await loadInto(top))) : null;
  if (top && there) {
    // Made the shell's own: this page (and its files) go when the frame moves on.
    const own = files.map((f) => ({ ...f, file: new top.File([f.file], f.file.name, { type: f.file.type, lastModified: f.file.lastModified }) }));
    there.start(own, label);
    return;
  }
  uploads().start(files, label);
  becomeShell();
}

/**
 * A shell opened before this code existed (the player's, from an older
 * visit) has no uploader: this module is loaded into it, so the upload
 * still runs there. Without that it ran in the frame, and leaving the page
 * stopped it (11 Dec). Answers the shell's uploader, or null.
 */
async function loadInto(top: Window & typeof globalThis): Promise<Uploads | null> {
  try {
    const script = top.document.createElement('script');
    script.type = 'module';
    // Its own copy, run afresh even where a copy was loaded before and lost.
    script.src = `${import.meta.url}${import.meta.url.includes('?') ? '&' : '?'}into-shell=${Date.now()}`;
    top.document.head.appendChild(script);
    for (let i = 0; i < 50 && !top.__makeUploads; i++) await new Promise((r) => setTimeout(r, 100));
    return top.__makeUploads?.() ?? null;
  } catch {
    return null;
  }
}

/** What is uploading now, wherever it runs (for a page opened mid-upload). */
export function currentUpload(): UploadState | null {
  try {
    return (window.top?.__uploads ?? window.__uploads)?.state ?? null;
  } catch {
    return window.__uploads?.state ?? null;
  }
}
