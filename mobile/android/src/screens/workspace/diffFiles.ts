// Split a commit's patch into per-file sections so the commit sheet can list files with their
// +/− counts and show one file's diff at a time.

export type PatchFile = { path: string; added: number; removed: number; patch: string };

export function splitPatch(patch: string): PatchFile[] {
  const out: PatchFile[] = [];
  for (const chunk of (patch || '').split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith('diff --git ')) continue;
    const head = chunk.slice(0, chunk.indexOf('\n') === -1 ? chunk.length : chunk.indexOf('\n'));
    const m = head.match(/ b\/(.+)$/);
    let added = 0, removed = 0;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) added += 1;
      else if (line.startsWith('-')) removed += 1;
    }
    out.push({ path: m ? m[1] : head.slice(11), added, removed, patch: chunk });
  }
  return out;
}
