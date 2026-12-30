// The "@" note picker's logic (web note_mentions.js): it starts at the top level, drills into
// folders ("@infra/"), and picking a note writes @[[note]], which the server expands on send.

export type NoteIndex = { notes: Array<{ id: string; kind?: string }>; folders: string[] };
export type NoteChoice = { kind: 'up' | 'folder' | 'note'; label: string; path: string };
/** The "@…" being typed: where the "@" is, where the cursor is, and what follows the "@". */
export type Mention = { at: number; end: number; typed: string };

const LIMIT = 50;
const parentOf = (id: string) => id.slice(0, Math.max(id.lastIndexOf('/'), 0));
const leafOf = (id: string) => id.slice(id.lastIndexOf('/') + 1);

/** Where the last edit ended, so the picker also works in the middle of a message. */
export function cursorAfterEdit(before: string, after: string): number {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let same = 0;
  while (same < before.length - start && same < after.length - start
    && before[before.length - 1 - same] === after[after.length - 1 - same]) same += 1;
  return after.length - same;
}

export function findMention(value: string, cursor: number): Mention | null {
  const match = /(?:^|\s)@([^@[\]\n]{0,200})$/.exec(value.slice(0, cursor));
  return match ? { at: cursor - match[1].length - 1, end: cursor, typed: match[1] } : null;
}

/** The part to search the server for: what follows the last "/". */
export const searchTerm = (typed: string) => typed.slice(typed.lastIndexOf('/') + 1);

export function noteChoices(typed: string, { notes, folders }: NoteIndex): NoteChoice[] {
  const folder = typed.slice(0, Math.max(typed.lastIndexOf('/'), 0));
  if (folder && !folders.includes(folder)) return [];
  const needle = searchTerm(typed).toLowerCase();
  const below = (id: string) => !folder || id.startsWith(`${folder}/`);
  const relative = (id: string) => (folder ? id.slice(folder.length + 1) : id);
  const dirs = folders.filter(id => below(id)
    && (needle ? leafOf(id).toLowerCase().includes(needle) : parentOf(id) === folder));
  const files = notes.filter(n => below(n.id) && (needle !== '' || parentOf(n.id) === folder));
  return [
    ...(folder ? [{ kind: 'up' as const, label: `‹ ${folder}`, path: parentOf(folder) }] : []),
    ...dirs.map(id => ({ kind: 'folder' as const, label: `${relative(id)}/`, path: id })),
    ...files.map(n => ({ kind: 'note' as const, label: relative(n.id), path: n.id })),
  ].slice(0, LIMIT);
}

export function applyChoice(value: string, mention: Mention, choice: NoteChoice): string {
  const insert = choice.kind === 'note' ? `@[[${choice.path}]] ` : `@${choice.path ? `${choice.path}/` : ''}`;
  return value.slice(0, mention.at) + insert + value.slice(mention.end);
}
