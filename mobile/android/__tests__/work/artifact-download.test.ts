// The download queue: tapping a file queues it at once, a file already in progress is never
// queued twice, progress is reported, and finished files land in Downloads and open with the
// app Android picks for their type.
type Progress = { totalBytesWritten: number; totalBytesExpectedToWrite: number };
const transfers: Array<{ url: string; headers: Record<string, string>; progress: (p: Progress) => void; finish: (status: number) => void; cancelAsync: jest.Mock }> = [];

jest.mock('expo-file-system', () => ({
  cacheDirectory: 'file:///cache/',
  makeDirectoryAsync: jest.fn(async () => undefined),
  deleteAsync: jest.fn(async () => undefined),
  createDownloadResumable: jest.fn((url: string, fileUri: string, options: { headers: Record<string, string> }, progress: (p: Progress) => void) => {
    let finish: (status: number) => void = () => undefined;
    const done = new Promise<{ status: number; uri: string } | undefined>(resolve => {
      finish = status => resolve(status ? { status, uri: fileUri } : undefined);
    });
    const cancelAsync = jest.fn(async () => finish(0));
    transfers.push({ url, headers: options.headers, progress, finish: s => finish(s), cancelAsync });
    return { downloadAsync: () => done, cancelAsync };
  }),
}));

import { act } from '@testing-library/react-native';
import { saveToken, resetAuthCache } from '../../src/api/auth';
import { checkArtifactUrl, downloadCheckArtifact, downloadEvidenceFile } from '../../src/api/artifactDownload';
import { useConnectionStore } from '../../src/store/connection';
import { PARALLEL_DOWNLOADS, mimeTypeFor, safeFileName, useDownloads } from '../../src/store/downloads';
import { MuDownloads } from '../../src/native/muDownloads';

const native = MuDownloads as unknown as Record<string, jest.Mock>;
const BASE = 'http://192.168.1.20:30311';
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const item = (id: string) => useDownloads.getState().items.find(d => d.id === id)!;

beforeEach(async () => {
  jest.clearAllMocks();
  transfers.length = 0;
  useDownloads.setState({ items: [] });
  resetAuthCache();
  await saveToken(BASE, 'tok-1');
  useConnectionStore.setState({ baseUrl: BASE });
});

it('queues at once, streams with the device token and progress, then saves into Downloads', async () => {
  const out = downloadCheckArtifact('job 1', 2, { path: 'reports/cov report.html', name: 'cov report.html' });
  expect(out).toEqual({ result: 'queued', message: 'Downloading cov report.html' });
  await flush();
  const url = `${BASE}/api/jobs/job%201/checks/2/files/reports/cov%20report.html`;
  expect(transfers[0].url).toBe(url);
  expect(transfers[0].headers.Authorization).toBe('Bearer tok-1');
  expect(item(url).status).toBe('downloading');

  act(() => transfers[0].progress({ totalBytesWritten: 40, totalBytesExpectedToWrite: 100 }));
  expect(item(url)).toMatchObject({ received: 40, total: 100 });

  await act(async () => transfers[0].finish(200));
  await flush();
  expect(native.saveToDownloads).toHaveBeenCalledWith(expect.stringContaining('file:///cache/downloads/'), 'cov report.html', 'text/html');
  expect(item(url)).toMatchObject({ status: 'done', uri: 'content://media/external/downloads/cov report.html' });
});

it('never queues a file twice while it is still in progress', async () => {
  downloadEvidenceFile('j', { file: 'capture.pcap', name: 'capture.pcap' });
  const again = downloadEvidenceFile('j', { file: 'capture.pcap', name: 'capture.pcap' });
  expect(again).toEqual({ result: 'already-downloading', message: 'capture.pcap is already downloading' });
  await flush();
  expect(transfers).toHaveLength(1);
  expect(useDownloads.getState().items).toHaveLength(1);
});

it('runs a few at a time and starts the next when one finishes', async () => {
  const urls = ['a', 'b', 'c'].map(n => checkArtifactUrl(BASE, 'j', 1, `${n}.bin`));
  ['a', 'b', 'c'].forEach(n => downloadCheckArtifact('j', 1, { path: `${n}.bin` }));
  await flush();
  expect(transfers).toHaveLength(PARALLEL_DOWNLOADS);
  expect(item(urls[2]).status).toBe('queued');
  await act(async () => transfers[0].finish(200));
  await flush();
  expect(transfers).toHaveLength(3);
});

it('reports a server refusal and never saves the error page; retry queues it again', async () => {
  downloadCheckArtifact('j', 1, { path: 'a.bin' });
  await flush();
  await act(async () => transfers[0].finish(401));
  await flush();
  const url = checkArtifactUrl(BASE, 'j', 1, 'a.bin');
  expect(item(url)).toMatchObject({ status: 'failed', error: 'This phone needs pairing again.' });
  expect(native.saveToDownloads).not.toHaveBeenCalled();

  act(() => useDownloads.getState().retry(url));
  await flush();
  expect(transfers).toHaveLength(2);
});

it('cancelling stops the transfer and frees the slot', async () => {
  downloadCheckArtifact('j', 1, { path: 'big.tar' });
  await flush();
  const url = checkArtifactUrl(BASE, 'j', 1, 'big.tar');
  await act(async () => useDownloads.getState().cancel(url));
  await flush();
  expect(transfers[0].cancelAsync).toHaveBeenCalled();
  expect(item(url).status).toBe('cancelled');
  expect(native.saveToDownloads).not.toHaveBeenCalled();
  // A cancelled file can be downloaded again.
  expect(downloadCheckArtifact('j', 1, { path: 'big.tar' }).result).toBe('queued');
});

it('opens a finished file with the type Android needs (an APK opens the installer)', async () => {
  downloadCheckArtifact('j', 1, { path: 'mucli.apk' });
  await flush();
  await act(async () => transfers[0].finish(200));
  await flush();
  const url = checkArtifactUrl(BASE, 'j', 1, 'mucli.apk');
  await expect(useDownloads.getState().open(url)).resolves.toBe('opened');
  expect(native.open).toHaveBeenCalledWith(expect.stringContaining('content://'), 'application/vnd.android.package-archive');
});

it('picks types from the name and never lets a name escape the folder', () => {
  expect(mimeTypeFor('x.apk', 'application/octet-stream')).toBe('application/vnd.android.package-archive');
  expect(mimeTypeFor('x.unknown', 'image/heic')).toBe('image/heic');
  expect(safeFileName('../../etc/passwd')).toBe('passwd');
  expect(safeFileName('..hidden')).toBe('hidden');
  expect(safeFileName('')).toBe('download');
});
