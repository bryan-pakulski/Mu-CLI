// The download queue. Tapping a file adds it here and returns at once; the file streams into the
// app cache with progress, then moves into the phone's Downloads folder (Downloads/Mu), where Files
// and other apps see it. A file already downloading is never queued twice. Finished files open
// with the app Android picks for their type (an APK opens the system installer).
import * as FileSystem from 'expo-file-system';
import { create } from 'zustand';
import { baseUrl } from '../api/client';
import { authHeaders } from '../api/auth';
import { MuDownloads, type OpenResult } from '../native/muDownloads';

export type DownloadStatus = 'queued' | 'downloading' | 'saving' | 'done' | 'failed' | 'cancelled';

export type Download = {
  /** The file's URL; one entry per URL. */
  id: string;
  name: string;
  mimeType: string;
  status: DownloadStatus;
  received: number;
  /** Total bytes, when the server says. */
  total: number | null;
  /** content:// URI in Downloads once done. */
  uri?: string;
  error?: string;
  startedAt: number;
};

export type EnqueueResult = 'queued' | 'already-downloading';

/** At most this many files download at once; the rest wait their turn. */
export const PARALLEL_DOWNLOADS = 2;

const ACTIVE: DownloadStatus[] = ['queued', 'downloading', 'saving'];
export const isActive = (d: Download) => ACTIVE.includes(d.status);

const MIME_BY_EXT: Record<string, string> = {
  apk: 'application/vnd.android.package-archive',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  json: 'application/json',
  xml: 'text/xml',
  html: 'text/html',
  htm: 'text/html',
  csv: 'text/csv',
  md: 'text/markdown',
  txt: 'text/plain',
  log: 'text/plain',
  patch: 'text/plain',
  diff: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
};

/** The type Android needs to pick the right app; the server's generic type loses to the name. */
export function mimeTypeFor(name: string, given?: string | null): string {
  const ext = name.toLowerCase().split('.').pop() || '';
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (given && given !== 'application/octet-stream') return given;
  return 'application/octet-stream';
}

/** A file name safe for the cache and Downloads (as the server's Content-Disposition). */
export function safeFileName(name: string): string {
  const clean = String(name || '').split('/').pop()!.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '').trim();
  return clean || 'download';
}

function statusError(status: number): string {
  if (status === 401) return 'This phone needs pairing again.';
  if (status === 404) return 'It\u2019s no longer on the server.';
  return `The server answered ${status}.`;
}

type State = {
  items: Download[];
  enqueue: (file: { url: string; name: string; mimeType?: string | null }) => EnqueueResult;
  cancel: (id: string) => void;
  retry: (id: string) => void;
  remove: (id: string) => void;
  clearFinished: () => void;
  open: (id: string) => Promise<OpenResult>;
};

// Running transfers, so they can be cancelled. Not state: nothing renders from them.
const running = new Map<string, FileSystem.DownloadResumable>();

export const useDownloads = create<State>((set, get) => {
  const patch = (id: string, change: Partial<Download>) =>
    set(state => ({ items: state.items.map(d => (d.id === id ? { ...d, ...change } : d)) }));

  const pump = () => {
    const { items } = get();
    let slots = PARALLEL_DOWNLOADS - items.filter(d => d.status === 'downloading' || d.status === 'saving').length;
    for (const d of items) {
      if (slots <= 0) break;
      if (d.status !== 'queued') continue;
      slots -= 1;
      void run(d.id);
    }
  };

  const run = async (id: string) => {
    const item = get().items.find(d => d.id === id);
    if (!item) return;
    patch(id, { status: 'downloading', received: 0, total: null, error: undefined });
    const dir = `${FileSystem.cacheDirectory}downloads/`;
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
    const tmp = `${dir}${Date.now()}-${safeFileName(item.name)}`;
    const transfer = FileSystem.createDownloadResumable(
      id, tmp, { headers: authHeaders(baseUrl()) },
      progress => patch(id, {
        received: progress.totalBytesWritten,
        total: progress.totalBytesExpectedToWrite > 0 ? progress.totalBytesExpectedToWrite : null,
      }),
    );
    running.set(id, transfer);
    try {
      const res = await transfer.downloadAsync();
      if (get().items.find(d => d.id === id)?.status !== 'downloading') return; // cancelled or removed
      if (!res) throw new Error('The download stopped.');
      if (res.status !== 200) throw new Error(statusError(res.status));
      patch(id, { status: 'saving' });
      const uri = await MuDownloads.saveToDownloads(res.uri, safeFileName(item.name), item.mimeType);
      patch(id, { status: 'done', uri });
    } catch (error) {
      if (get().items.find(d => d.id === id)?.status === 'cancelled') return;
      patch(id, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
    } finally {
      running.delete(id);
      await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => undefined);
      pump();
    }
  };

  return {
    items: [],
    enqueue: ({ url, name, mimeType }) => {
      const existing = get().items.find(d => d.id === url);
      if (existing && isActive(existing)) return 'already-downloading';
      const entry: Download = {
        id: url, name: safeFileName(name), mimeType: mimeTypeFor(name, mimeType),
        status: 'queued', received: 0, total: null, startedAt: Date.now(),
      };
      // Newest first; a finished or failed copy of the same file is replaced.
      set(state => ({ items: [entry, ...state.items.filter(d => d.id !== url)] }));
      pump();
      return 'queued';
    },
    cancel: id => {
      const item = get().items.find(d => d.id === id);
      if (!item || !isActive(item)) return;
      patch(id, { status: 'cancelled' });
      void running.get(id)?.cancelAsync().catch(() => undefined);
      pump();
    },
    retry: id => {
      const item = get().items.find(d => d.id === id);
      if (!item || isActive(item)) return;
      patch(id, { status: 'queued', error: undefined, received: 0, total: null });
      pump();
    },
    remove: id => {
      get().cancel(id);
      set(state => ({ items: state.items.filter(d => d.id !== id) }));
    },
    clearFinished: () => set(state => ({ items: state.items.filter(isActive) })),
    open: async id => {
      const item = get().items.find(d => d.id === id);
      if (!item?.uri) throw new Error('It hasn\u2019t finished downloading.');
      return MuDownloads.open(item.uri, item.mimeType);
    },
  };
});

/** Queue a server file; the toast text for what happened. */
export function downloadFile(file: { url: string; name: string; mimeType?: string | null }): { result: EnqueueResult; message: string } {
  const result = useDownloads.getState().enqueue(file);
  const name = safeFileName(file.name);
  return {
    result,
    message: result === 'queued' ? `Downloading ${name}` : `${name} is already downloading`,
  };
}
