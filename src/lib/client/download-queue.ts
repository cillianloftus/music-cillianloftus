/**
 * What is still to be downloaded onto this device, kept in IndexedDB so it
 * outlives the page, the tab and the browser: background-work.ts works
 * through it, and the service worker (public/sw.js, which has its own copy
 * of these names) files what arrived while the site was closed.
 */

import type { DeviceFile } from './device-files';

/**
 * waiting: not begun. sent: with the browser's own background downloads, in
 * batch `chunk`. kept: downloaded, held in the cache until the folder may be
 * written to. saved: in the folder, not yet noted. failed: given up on.
 */
export type QueueState = 'waiting' | 'sent' | 'kept' | 'saved' | 'failed';

export type Wanted = Pick<DeviceFile, 'id' | 'name' | 'dir' | 'file' | 'bytes' | 'title'>;

export interface Queued extends Wanted {
  state: QueueState;
  chunk: string | null;
  tries: number;
  /** Its place in line. */
  order: number;
}

/** A batch for the browser: small enough for the worker to file in the few minutes it is given. */
export const CHUNK_BYTES = 300 * 1024 ** 2;
/** Batches with the browser at once (it takes five from a site). */
export const CHUNKS = 4;
/** Tries before a file is given up on. */
export const TRIES = 3;

/** Set while anything is queued, so other pages need not open the database to find out. */
const FLAG = 'downloads-pending';
/** The ids this device has, as Files remembers them. */
const HERE = 'downloaded-files';

export const mayHaveQueue = (): boolean => {
  try {
    return localStorage.getItem(FLAG) !== null;
  } catch {
    return false;
  }
};

const setFlag = (on: boolean) => {
  try {
    if (on) localStorage.setItem(FLAG, '1');
    else localStorage.removeItem(FLAG);
  } catch {
    /* nowhere to keep it */
  }
};

/** Splits files into batches, in order, at most `room` of them. One bigger than a batch goes alone. */
export function batches<T extends { bytes: number }>(files: T[], room: number, most = CHUNK_BYTES): T[][] {
  const out: T[][] = [];
  let bytes = 0;
  for (const f of files) {
    const last = out.at(-1);
    if (last && bytes + f.bytes <= most) {
      last.push(f);
      bytes += f.bytes;
    } else {
      if (out.length >= room) break;
      out.push([f]);
      bytes = f.bytes;
    }
  }
  return room > 0 ? out : [];
}

/** After a try that did not work: back in line, or given up on. */
export const afterFailure = (q: Queued): Queued => ({ ...q, chunk: null, tries: q.tries + 1, state: q.tries + 1 >= TRIES ? 'failed' : 'waiting' });

function database(name: string, store: string, options?: IDBObjectStoreParameters): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(store, options);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function use<T>(name: string, store: string, options: IDBObjectStoreParameters | undefined, mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const db = await database(name, store, options);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = act(tx.objectStore(store));
      tx.oncomplete = () => resolve(request?.result as T);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const queue = <T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T> | void) => use('downloads', 'queue', { keyPath: 'id' }, mode, act);
const handles = <T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T> | void) => use('download-folder', 'handles', undefined, mode, act);

export async function queued(): Promise<Queued[]> {
  const all = await queue<Queued[]>('readonly', (s) => s.getAll() as IDBRequest<Queued[]>);
  if (all.length === 0) setFlag(false);
  return all.sort((a, b) => a.order - b.order);
}

export async function put(items: Queued[]): Promise<void> {
  if (items.length === 0) return;
  setFlag(true);
  await queue('readwrite', (s) => {
    for (const q of items) s.put(q);
  });
}

export async function drop(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await queue('readwrite', (s) => {
    for (const id of ids) s.delete(id);
  });
}

/** Adds files to the line; ones already in it keep their place, ones given up on get a fresh go. */
export async function enqueue(files: Wanted[]): Promise<void> {
  const there = new Map((await queued()).map((q) => [q.id, q]));
  const now = Date.now();
  await put(
    files
      .filter((f) => (there.get(f.id)?.state ?? 'failed') === 'failed')
      .map(({ id, name, dir, file, bytes, title }, i) => ({ id, name, dir, file, bytes, title, state: 'waiting' as const, chunk: null, tries: 0, order: now + i / 1e5 })),
  );
}

/** The ids this device is remembered to have. */
export function remembered(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HERE) ?? '[]') as string[];
  } catch {
    return [];
  }
}

export function rememberAll(ids: string[]): void {
  try {
    localStorage.setItem(HERE, JSON.stringify([...new Set(ids)]));
  } catch {
    /* not remembered, then */
  }
}

export type Folder = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
  requestPermission(o: { mode: 'readwrite' }): Promise<PermissionState>;
};

/** The folder chosen on this device (Files), if any. */
export const savedFolder = (): Promise<Folder | null> =>
  handles<Folder>('readonly', (s) => s.get('music') as IDBRequest<Folder>).then(
    (f) => f ?? null,
    () => null,
  );
export const saveFolder = (folder: Folder): Promise<void> => handles('readwrite', (s) => void s.put(folder, 'music'));

export const canWrite = async (folder: Folder | null): Promise<boolean> =>
  folder !== null && (await folder.queryPermission({ mode: 'readwrite' }).catch(() => 'denied')) === 'granted';

/** Writes a download into its place: Artist / Album / 01 Title. A broken copy is thrown away, never left half written. */
export async function writeInto(folder: FileSystemDirectoryHandle, f: Pick<Wanted, 'dir' | 'file'>, body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<void> {
  let parent = folder;
  for (const part of f.dir) parent = await parent.getDirectoryHandle(part, { create: true });
  const writable = await (await parent.getFileHandle(f.file, { create: true })).createWritable();
  await body.pipeTo(writable, signal ? { signal } : {});
}
