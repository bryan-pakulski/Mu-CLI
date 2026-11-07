// Workspace view (web fragments/workspace_panel.html): git changes, commit history, notes and the
// feature board, served by /api/code (mu/gui/routers/workspace_code.py).

import { api } from './client';

export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface ChangedFile { path: string; code: string; status: ChangeStatus }

export interface CodeStatus {
  root: string;
  branch: string | null;
  files: ChangedFile[];
  diff: string;
  truncated: boolean;
}

export type RefKind = 'head' | 'branch' | 'remote' | 'tag';
export interface CommitRef { name: string; kind: RefKind }

export interface Commit {
  sha: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  /** Parent SHAs (two or more for a merge); drives the flow graph. */
  parents?: string[];
  refs?: CommitRef[];
}

export interface ChurnFile { path: string; commits: number; added: number; deleted: number; churn: number; authors: number; last: string }
export interface Churn { root: string; days: number; commits: number; files: ChurnFile[] }

export interface CommitDetail extends Commit {
  body: string;
  files: string[];
  stat: string;
  diff: string;
  truncated: boolean;
}

export interface BoardTask {
  id: number;
  title: string;
  status: string;
  objective: string;
  origin: string;
  criteria_total: number;
  criteria_met: number;
}

export interface Board {
  feature: { id: string | null; title: string | null; status: string | null } | null;
  columns: Array<{ id: string; title: string; tasks: BoardTask[] }>;
}

export const workspaceApi = {
  status: () => api.get<CodeStatus>('/api/code/status'),
  /** One changed file's diff against HEAD; an untracked file comes back as all added. */
  diff: (path: string) =>
    api.get<{ path: string; status: ChangeStatus; diff: string; truncated: boolean }>('/api/code/diff', { query: { path } }),
  /** Newest first in topological order over every branch; `path` limits it to one file or folder. */
  log: (skip = 0, limit = 50, opts: { path?: string; all?: boolean } = {}) =>
    api.get<{ root: string; commits: Commit[] }>('/api/code/log', {
      query: { skip, limit, ...(opts.path ? { path: opts.path } : {}), ...(opts.all === false ? { all: false } : {}) },
    }),
  churn: (days = 90) => api.get<Churn>('/api/code/churn', { query: { days } }),
  commit: (sha: string) => api.get<CommitDetail>(`/api/code/commit/${encodeURIComponent(sha)}`),
  notes: () => api.get<{ content: string }>('/api/code/notes'),
  saveNotes: (content: string) => api.put<{ ok: boolean }>('/api/code/notes', { content }),
  board: () => api.get<Board>('/api/code/board'),
};

/** The composer token the server expands into the commit's detail (workspace_code.expand_commit_refs). */
export function commitRef(commit: Pick<Commit, 'sha' | 'short'>): string {
  return `@commit:${commit.short || commit.sha.slice(0, 8)}`;
}

export function filterCommits(commits: Commit[], query: string): Commit[] {
  const q = query.trim().toLowerCase();
  if (!q) return commits;
  return commits.filter(c => [c.sha, c.subject, c.author].some(v => v.toLowerCase().includes(q)));
}
