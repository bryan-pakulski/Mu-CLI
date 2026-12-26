// Server files the phone can download: check artifacts, evidence, job attachments and patches,
// and session artifacts. Every one goes through the download queue (src/store/downloads.ts),
// which streams it with this phone's device token and saves it into Downloads/Mu.
import { baseUrl } from './client';
import { downloadFile, type EnqueueResult } from '../store/downloads';

export { safeFileName } from '../store/downloads';

export type QueuedDownload = { result: EnqueueResult; message: string };

const enc = encodeURIComponent;

export function checkArtifactUrl(base: string, jobId: string, run: number, path: string): string {
  return `${base}/api/jobs/${enc(jobId)}/checks/${enc(String(run))}/files/${path.split('/').map(enc).join('/')}`;
}

export function evidenceFileUrl(base: string, jobId: string, file: string): string {
  return `${base}/api/jobs/${enc(jobId)}/evidence/${file.split('/').map(enc).join('/')}`;
}

export function jobAttachmentUrl(base: string, jobId: string, name: string): string {
  return `${base}/api/jobs/${enc(jobId)}/attachments/${enc(name)}`;
}

export function jobPatchUrl(base: string, jobId: string, source = ''): string {
  return `${base}/api/jobs/${enc(jobId)}/patch${source ? `?source=${enc(source)}` : ''}`;
}

export function downloadCheckArtifact(jobId: string, run: number, file: { path: string; name?: string | null }): QueuedDownload {
  return downloadFile({ url: checkArtifactUrl(baseUrl(), jobId, run, file.path), name: file.name || file.path });
}

export function downloadEvidenceFile(jobId: string, item: { file: string; name?: string }): QueuedDownload {
  return downloadFile({ url: evidenceFileUrl(baseUrl(), jobId, item.file), name: item.name || item.file });
}

/** A folder job's result (or one extra source's): the change as a patch, applied with `git apply`. */
export function downloadJobPatch(jobId: string, source = ''): QueuedDownload {
  return downloadFile({ url: jobPatchUrl(baseUrl(), jobId, source), name: `job-${jobId.slice(0, 12)}${source ? `-${source}` : ''}.patch` });
}

export function downloadJobAttachment(jobId: string, item: { name: string }): QueuedDownload {
  return downloadFile({ url: jobAttachmentUrl(baseUrl(), jobId, item.name), name: item.name });
}

/** Any server file by URL (session artifacts, visualizations). */
export function downloadServerFile(url: string, name: string, mimeType?: string | null): QueuedDownload {
  return downloadFile({ url, name, mimeType });
}
