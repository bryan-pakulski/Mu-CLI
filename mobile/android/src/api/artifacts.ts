import { api, baseUrl } from './client';

export interface ArtifactDescriptor {
  artifact_id: string;
  name: string;
  size: number;
  mime_type: string;
  created_at: number;
  download_url: string;
  kind?: 'file' | 'visualization';
  display?: 'download' | 'inline';
  title?: string;
  height?: number;
  view_url?: string;
}

const INLINE_MEDIA: Record<string, 'image' | 'video'> = {
  'image/png': 'image', 'image/jpeg': 'image', 'video/mp4': 'video', 'video/webm': 'video',
};

/** Screenshots and recordings the chat shows in place; null for every other file. */
export function inlineMediaKind(artifact: ArtifactDescriptor): 'image' | 'video' | null {
  if (artifact.kind !== 'file' || artifact.display !== 'inline') return null;
  return INLINE_MEDIA[String(artifact.mime_type || '').split(';')[0].trim().toLowerCase()] ?? null;
}

export const artifactsApi = {
  list: (sessionName: string) =>
    api.get<{ artifacts: ArtifactDescriptor[] }>(
      `/api/sessions/${encodeURIComponent(sessionName)}/artifacts`,
      { query: { _ts: Date.now() } },
    ),
  downloadUrl: (sessionName: string, artifactId: string) =>
    `${baseUrl()}/api/sessions/${encodeURIComponent(sessionName)}/artifacts/${encodeURIComponent(artifactId)}/download`,
  viewUrl: (sessionName: string, artifactId: string) =>
    `${baseUrl()}/api/sessions/${encodeURIComponent(sessionName)}/artifacts/${encodeURIComponent(artifactId)}/view`,
  remove: (sessionName: string, artifactId: string) =>
    api.delete<{ ok: boolean; artifact_id: string }>(
      `/api/sessions/${encodeURIComponent(sessionName)}/artifacts/${encodeURIComponent(artifactId)}`,
    ),
};
