// Pure helpers for the Cursor-style workspace: the Explorer tree (expanded in place, children
// loaded lazily), the source-control status letters and the editor's breadcrumbs.

import type { FileEntry } from '../../api/files';
import type { ChangeStatus } from '../../api/workspace';

/** Loaded children per directory path; a missing key means "not fetched yet". */
export type Kids = Record<string, FileEntry[]>;

export type TreeRow = { entry: FileEntry; depth: number; open: boolean; loaded: boolean };

/** Record every pre-fetched `children` list (the server pre-loads two levels; null = lazy). */
export function seedKids(entries: FileEntry[], kids: Kids = {}): Kids {
  for (const e of entries) {
    if (e.is_dir && Array.isArray(e.children)) {
      kids[e.path] = e.children;
      seedKids(e.children, kids);
    }
  }
  return kids;
}

/** Folders first, then files, each by name (case-insensitive), like an editor's explorer. */
export function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : a.is_dir ? -1 : 1));
}

/** The visible rows: open folders contribute their (loaded) children one level deeper. */
export function flattenTree(roots: FileEntry[], kids: Kids, expanded: Record<string, boolean>, depth = 0, out: TreeRow[] = []): TreeRow[] {
  for (const entry of sortEntries(roots)) {
    const open = entry.is_dir && !!expanded[entry.path];
    const loaded = entry.path in kids;
    out.push({ entry, depth, open, loaded });
    if (open && loaded) flattenTree(kids[entry.path], kids, expanded, depth + 1, out);
  }
  return out;
}

export const STATUS_LETTER: Record<ChangeStatus, string> = { modified: 'M', added: 'A', untracked: 'U', deleted: 'D', renamed: 'R' };
export const STATUS_TONE: Record<ChangeStatus, 'caution' | 'ok' | 'danger' | 'info'> = {
  modified: 'caution', added: 'ok', untracked: 'ok', deleted: 'danger', renamed: 'info',
};

/** "dir/sub/file.py" → { name: "file.py", dir: "dir/sub" }. */
export function splitPath(path: string): { name: string; dir: string } {
  const parts = path.split('/');
  const name = parts.pop() || path;
  return { name, dir: parts.join('/') };
}

/** Path segments shown above the editor: the workspace folder's name, then the path inside it. */
export function breadcrumbs(path: string, roots: string[]): string[] {
  const root = [...roots].sort((a, b) => b.length - a.length).find(r => path === r || path.startsWith(`${r.replace(/\/$/, '')}/`));
  if (!root) return path.split('/').filter(Boolean);
  const rel = path.slice(root.replace(/\/$/, '').length).split('/').filter(Boolean);
  return [root.split('/').filter(Boolean).pop() || root, ...rel];
}

/** A display name for a tokenizer language. */
export function languageLabel(lang: string): string {
  const names: Record<string, string> = {
    python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript', bash: 'Shell', json: 'JSON', yaml: 'YAML',
    html: 'HTML', css: 'CSS', sql: 'SQL', go: 'Go', rust: 'Rust', java: 'Java', cpp: 'C/C++', ruby: 'Ruby', php: 'PHP',
    markdown: 'Markdown', diff: 'Diff',
  };
  return names[lang] || 'Plain text';
}
