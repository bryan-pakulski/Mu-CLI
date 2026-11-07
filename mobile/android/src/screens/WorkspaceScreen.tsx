// Workspace (web fragments/workspace_panel.html), Cursor-style on a phone: an Explorer tree that
// expands in place, a source-control list (status letters, one file's diff at a time), commit
// history with its flow graph, hotspots, notes and the feature board. Files open in a full-screen
// editor: breadcrumbs, a line-number gutter and syntax highlighting, with Edit to change and save.
// History's "Ask in chat" hands the composer an @commit:<sha> reference the server expands.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { filesApi, type FileEntry } from '../api/files';
import {
  commitRef, filterCommits, workspaceApi,
  type Board, type ChangedFile, type Churn, type CodeStatus, type Commit, type CommitDetail,
} from '../api/workspace';
import { PanelPage } from '../components/chat/PanelPage';
import { useComposerDraft } from '../store/composerDraft';
import { useTheme } from '../theme/ThemeContext';
import type { WashColors } from '../theme/tokens';
import { radii, spacing } from '../theme/tokens';
import {
  BoardSection, Button, DiffView, Icon, Pressable, Row, Sheet, Text, TextField, languageForPath, useToast,
  type IconName,
} from '../ui';
import { CodeView } from './workspace/CodeView';
import { layoutGraph } from './workspace/graph';
import { GraphCell, ROW_HEIGHT } from './workspace/GraphCell';
import { Hotspots, type Window } from './workspace/Hotspots';
import { splitPatch } from './workspace/diffFiles';
import {
  breadcrumbs, flattenTree, languageLabel, seedKids, splitPath, STATUS_LETTER, STATUS_TONE, type Kids,
} from './workspace/explorer';

type Tab = 'explorer' | 'changes' | 'history' | 'hotspots' | 'notes' | 'board';

const PAGE = 200;
const NOTES_DEBOUNCE_MS = 600;
const INDENT = 14;

type OpenFile = { path: string; content: string; original: string; readonly: boolean; why?: string; mtime?: number };
type OpenDiff = { path: string; status: ChangedFile['status']; patch: string; abs: string; truncated?: boolean };

/** A file's icon tint: its language's syntax colour, so kinds of file read apart at a glance. */
function fileTint(colors: WashColors, path: string): string {
  const lang = languageForPath(path);
  if (lang === 'python' || lang === 'go' || lang === 'rust') return colors.syntax.type;
  if (lang === 'javascript' || lang === 'typescript') return colors.syntax.number;
  if (lang === 'json' || lang === 'yaml') return colors.syntax.string;
  if (lang === 'html' || lang === 'css') return colors.syntax.keyword;
  if (lang === 'bash' || lang === 'sql') return colors.syntax.func;
  return colors.ink3;
}

function fileIcon(path: string): IconName {
  return languageForPath(path) === 'markdown' || /\.(txt|rst)$/i.test(path) ? 'file-text' : 'file';
}

export function WorkspaceScreen() {
  const toast = useToast();
  const navigation = useNavigation<any>();
  const setDraft = useComposerDraft(s => s.setDraft);
  const { colors } = useTheme();
  const [tab, setTab] = useState<Tab>('changes');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [status, setStatus] = useState<CodeStatus | null>(null);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [moreCommits, setMoreCommits] = useState(true);
  const [query, setQuery] = useState('');
  const [commit, setCommit] = useState<CommitDetail | null>(null);
  const [commitFile, setCommitFile] = useState<string | null>(null);
  const [churn, setChurn] = useState<Churn | null>(null);
  const [days, setDays] = useState<Window>('90');
  const [hotFile, setHotFile] = useState<string | null>(null);
  const [fileLog, setFileLog] = useState<Commit[]>([]);
  const [roots, setRoots] = useState<FileEntry[]>([]);
  const [kids, setKids] = useState<Kids>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [file, setFile] = useState<OpenFile | null>(null);
  const [editing, setEditing] = useState(false);
  const [diff, setDiff] = useState<OpenDiff | null>(null);
  const [notes, setNotes] = useState('');
  const [notesState, setNotesState] = useState<'' | 'saving' | 'saved'>('');
  const notesTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [board, setBoard] = useState<Board | null>(null);

  const guard = useCallback(async (fn: () => Promise<void>) => {
    try { setError(null); await fn(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); setRefreshing(false); }
  }, []);

  const loadTree = useCallback(async () => {
    const res = await filesApi.getTree();
    const top = res.roots || res.entries || [];
    setRoots(top);
    setKids(seedKids(top));
    // Workspace folders start open when the server pre-fetched them.
    setExpanded(prev => {
      const next = { ...prev };
      for (const r of top) if (Array.isArray(r.children) && !(r.path in prev)) next[r.path] = true;
      return next;
    });
  }, []);

  const loadTab = useCallback((which: Tab, opts: { reset?: boolean } = {}) => guard(async () => {
    if (which === 'changes') setStatus(await workspaceApi.status());
    else if (which === 'history') {
      const skip = opts.reset ? 0 : commits.length;
      const res = await workspaceApi.log(skip, PAGE);
      setCommits(prev => (opts.reset ? res.commits : prev.concat(res.commits)));
      setMoreCommits(res.commits.length === PAGE);
    } else if (which === 'hotspots') {
      setChurn(await workspaceApi.churn(Number(days)));
    } else if (which === 'explorer') {
      await loadTree();
    } else if (which === 'notes') { setNotes((await workspaceApi.notes()).content); setNotesState(''); }
    else setBoard(await workspaceApi.board());
  }), [guard, commits.length, days, loadTree]);

  // The board tab exists only while a feature is active (the web shows it in feature mode).
  useFocusEffect(useCallback(() => {
    setLoading(true);
    void loadTab(tab, { reset: true });
    workspaceApi.board().then(setBoard).catch(() => setBoard(null));
  }, [tab])); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => { if (notesTimer.current) clearTimeout(notesTimer.current); }, []);

  const switchTab = (key: string) => { setTab(key as Tab); setError(null); };
  const refresh = () => { setRefreshing(true); void loadTab(tab, { reset: true }); };

  const toggleDir = async (entry: FileEntry) => {
    if (expanded[entry.path]) { setExpanded(e => ({ ...e, [entry.path]: false })); return; }
    setExpanded(e => ({ ...e, [entry.path]: true }));
    if (entry.path in kids) return;
    try {
      const res = await filesApi.getTree(entry.path);
      const entries = res.entries || res.roots || [];
      setKids(k => seedKids(entries, { ...k, [entry.path]: entries }));
    } catch (e) {
      setExpanded(x => ({ ...x, [entry.path]: false }));
      toast(`Couldn't open ${entry.name}: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    }
  };

  const openFile = async (path: string) => {
    try {
      const res = await filesApi.readFile(path);
      setEditing(false);
      setFile({ path, content: res.content, original: res.content, readonly: !!res.readonly, why: res.why, mtime: res.mtime });
    } catch (e) {
      toast(`Couldn't open ${path.split('/').pop()}: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    }
  };

  const saveFile = async () => {
    if (!file || file.readonly) return;
    try {
      const res = await filesApi.save(file.path, file.content, file.mtime);
      setFile({ ...file, original: file.content, mtime: res.mtime ?? file.mtime });
      toast('Saved', 'ok');
    } catch (e) {
      toast(`Couldn't save: ${e instanceof Error ? e.message : String(e)}`, 'danger');
    }
  };

  // A change opens its own diff, fetched per file so a large working tree never truncates it
  // away (an untracked file shows as all added).
  const openChange = async (f: ChangedFile) => {
    if (!status) return;
    const abs = `${status.root}/${f.path}`;
    try {
      const res = await workspaceApi.diff(f.path);
      setDiff({ path: f.path, status: res.status, patch: res.diff, abs, truncated: res.truncated });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'danger');
    }
  };

  const openCommit = async (c: Commit) => {
    try { setCommit(await workspaceApi.commit(c.sha)); setCommitFile(null); }
    catch (e) { toast(e instanceof Error ? e.message : String(e), 'danger'); }
  };

  const changeDays = (d: Window) => guard(async () => {
    setDays(d);
    setHotFile(null);
    setChurn(await workspaceApi.churn(Number(d)));
  });

  // A hotspot file lists the commits that touched it (its own line of history).
  const openHotFile = (path: string | null) => {
    setHotFile(path);
    setFileLog([]);
    if (!path) return;
    workspaceApi.log(0, 50, { path, all: false })
      .then(res => setFileLog(res.commits))
      .catch(e => toast(e instanceof Error ? e.message : String(e), 'danger'));
  };

  const askAbout = (c: Pick<Commit, 'sha' | 'short'>) => {
    setDraft(`What did we do in ${commitRef(c)} ? `);
    setCommit(null);
    if (navigation?.canGoBack?.()) navigation.goBack();
  };

  const editNotes = (text: string) => {
    setNotes(text);
    setNotesState('saving');
    if (notesTimer.current) clearTimeout(notesTimer.current);
    notesTimer.current = setTimeout(() => {
      workspaceApi.saveNotes(text)
        .then(() => setNotesState('saved'))
        .catch(e => { setNotesState(''); toast(e instanceof Error ? e.message : String(e), 'danger'); });
    }, NOTES_DEBOUNCE_MS);
  };

  const tabs = [
    { key: 'explorer', label: 'Explorer' },
    { key: 'changes', label: 'Changes', count: status?.files.length || null },
    { key: 'history', label: 'History' },
    { key: 'hotspots', label: 'Hotspots' },
    { key: 'notes', label: 'Notes' },
    ...(board?.feature ? [{ key: 'board', label: 'Board' }] : []),
  ];

  const state = tab === 'changes' && status
    ? [{ text: status.branch || 'detached', tone: 'quiet' as const },
       { text: status.files.length ? `${status.files.length} changed` : 'Working tree clean' }]
    : tab === 'hotspots' && churn ? [{ text: `${churn.files.length} files`, tone: 'quiet' as const }, { text: `${churn.commits} commits in ${churn.days} days` }]
    : tab === 'explorer' && roots.length ? [{ text: roots.map(r => r.name).join(', '), tone: 'quiet' as const }]
    : tab === 'notes' && notesState ? [{ text: notesState === 'saving' ? 'Saving…' : 'Saved', tone: 'quiet' as const }]
    : tab === 'board' && board?.feature ? [{ text: board.feature.title || board.feature.id || 'Feature' }]
    : undefined;

  const graph = useMemo(() => layoutGraph(commits), [commits]);
  const hits = useMemo(() => new Set(filterCommits(commits, query).map(c => c.sha)), [commits, query]);
  const patchFiles = useMemo(() => splitPatch(commit?.diff || ''), [commit]);
  const patchMax = Math.max(1, ...patchFiles.map(f => f.added + f.removed));
  const selectedPatch = patchFiles.find(f => f.path === commitFile) || null;
  const dirty = !!file && file.content !== file.original;
  const treeRows = useMemo(() => flattenTree(roots, kids, expanded), [roots, kids, expanded]);
  // Explorer decorations: changed files carry their status letter (absolute path → status).
  const changedAt = useMemo(() => {
    const out: Record<string, ChangedFile['status']> = {};
    for (const f of status?.files || []) out[`${status!.root}/${f.path}`] = f.status;
    return out;
  }, [status]);
  const rootPaths = useMemo(() => [...roots.map(r => r.path), ...(status ? [status.root] : [])], [roots, status]);
  const fileLang = file ? languageForPath(file.path) : 'plain';
  const fileLines = file ? file.content.split('\n').length : 0;

  const crumbLine = (path: string, testID: string) => (
    <Text variant="monoSm" tone="ink3" numberOfLines={1} ellipsizeMode="head" testID={testID} style={styles.crumbs}>
      {breadcrumbs(path, rootPaths).join('  ›  ')}
    </Text>
  );

  const statusLetter = (s: ChangedFile['status']) => (
    <Text variant="monoSm" tone={STATUS_TONE[s]} accessibilityLabel={s} style={styles.letter}>{STATUS_LETTER[s]}</Text>
  );

  return (
    <PanelPage testID="workspace-screen" title="Workspace" tabs={tabs} tab={tab} onTab={switchTab} state={state}
      loading={loading} error={error} onRetry={() => void loadTab(tab, { reset: true })}
      refreshing={refreshing} onRefresh={refresh}
      toolbar={tab === 'history' ? (
        <TextField value={query} onChangeText={setQuery} placeholder="Search commits" testID="workspace-commit-search"
          accessibilityLabel="Search commits" autoCapitalize="none" />
      ) : undefined}>

      {tab === 'explorer' ? (
        <View accessibilityRole="list" accessibilityLabel="Workspace files" testID="explorer">
          {!treeRows.length ? <Text variant="body" tone="ink3">No workspace attached.</Text> : null}
          {treeRows.map(({ entry, depth, open }) => {
            const change = changedAt[entry.path];
            return (
              <Pressable key={entry.path} testID={`file-${entry.name}`} scale={false}
                onPress={() => void (entry.is_dir ? toggleDir(entry) : openFile(entry.path))}
                accessibilityRole="button"
                accessibilityState={entry.is_dir ? { expanded: open } : undefined}
                accessibilityLabel={`${entry.is_dir ? 'Folder' : 'File'} ${entry.name}${change ? `, ${change}` : ''}`}
                style={({ pressed }) => [styles.treeRow, { paddingLeft: spacing.xs + depth * INDENT }, pressed ? { backgroundColor: colors.sunken } : null]}>
                {Array.from({ length: depth }, (_x, d) => (
                  <View key={d} style={[styles.guide, { left: spacing.xs + d * INDENT + 7, backgroundColor: colors.hairline }]} />
                ))}
                <View style={styles.chev}>
                  {entry.is_dir ? <Icon name={open ? 'chevron-down' : 'chevron-right'} size="sm" color={colors.ink3} /> : null}
                </View>
                <Icon name={entry.is_dir ? (open ? 'folder-open' : 'folder') : fileIcon(entry.path)} size="sm"
                  color={entry.is_dir ? colors.accent.ink : fileTint(colors, entry.path)} />
                <Text variant="body" numberOfLines={1}
                  style={[styles.flex, change ? { color: colors[STATUS_TONE[change]].ink } : null]}>{entry.name}</Text>
                {change ? statusLetter(change) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {tab === 'changes' && status ? (
        <View style={styles.gap}>
          <View accessibilityRole="list" accessibilityLabel="Changed files">
            {status.files.map(f => {
              const { name, dir } = splitPath(f.path);
              return (
                <Pressable key={f.path} testID={`change-${f.path}`} scale={false} onPress={() => void openChange(f)}
                  accessibilityRole="button" accessibilityLabel={`${f.status} ${f.path}`}
                  style={({ pressed }) => [styles.scmRow, pressed ? { backgroundColor: colors.sunken } : null]}>
                  <Icon name={fileIcon(f.path)} size="sm" color={fileTint(colors, f.path)} />
                  <Text variant="body" numberOfLines={1} style={[styles.scmName, f.status === 'deleted' ? styles.struck : null]}>
                    {name}
                    {dir ? <Text variant="caption" tone="ink3">{`  ${dir}`}</Text> : null}
                  </Text>
                  {statusLetter(f.status)}
                </Pressable>
              );
            })}
          </View>
          {status.truncated ? <Text variant="caption" tone="ink3">Diff truncated.</Text> : null}
        </View>
      ) : null}

      {tab === 'history' ? (
        <View style={styles.gap}>
          {/* The flow graph runs down the left; a search dims non-matching commits instead of
              removing them, so the lanes stay intact. */}
          <View accessibilityRole="list" accessibilityLabel="Commits, newest first">
            {commits.map((c, i) => (
              <Pressable key={c.sha} testID={`commit-${c.short}`} onPress={() => void openCommit(c)} scale={false}
                accessibilityRole="button" accessibilityLabel={`Commit ${c.short}: ${c.subject}`}
                style={({ pressed }) => [styles.logRow, { opacity: hits.has(c.sha) ? 1 : 0.35 }, pressed ? { backgroundColor: colors.sunken } : null]}>
                <GraphCell row={graph.rows[i]} lanes={graph.width} />
                <View style={styles.logMain}>
                  <View style={styles.logTop}>
                    {(c.refs || []).map(r => (
                      <View key={`${r.kind}-${r.name}`} testID={`ref-${r.name}`}
                        style={[styles.ref, { backgroundColor: r.kind === 'tag' ? colors.caution.wash : r.kind === 'head' ? colors.accent.wash : r.kind === 'branch' ? colors.info.wash : colors.sunken }]}>
                        <Text variant="monoSm" style={{ color: r.kind === 'tag' ? colors.caution.ink : r.kind === 'head' ? colors.accent.ink : r.kind === 'branch' ? colors.info.ink : colors.ink2 }}>{r.name}</Text>
                      </View>
                    ))}
                    <Text variant="body" numberOfLines={1} style={styles.flex}>{c.subject}</Text>
                  </View>
                  <Text variant="monoSm" tone="ink3" numberOfLines={1}>{`${c.short} · ${c.author.split(' ')[0]} · ${c.date.slice(0, 10)}`}</Text>
                </View>
              </Pressable>
            ))}
          </View>
          {!commits.length ? <Text variant="body" tone="ink3">No commits yet.</Text> : null}
          {commits.length && !hits.size ? <Text variant="body" tone="ink3">No commits match.</Text> : null}
          {moreCommits && commits.length ? (
            <Button label="Load older commits" variant="ghost" onPress={() => void loadTab('history')} testID="commits-more" />
          ) : null}
        </View>
      ) : null}

      {tab === 'hotspots' && churn ? (
        <Hotspots churn={churn} days={days} onDays={d => void changeDays(d)} hotFile={hotFile} fileLog={fileLog}
          onOpenFile={openHotFile} onOpenCommit={c => void openCommit(c)} />
      ) : null}

      {tab === 'notes' ? (
        <TextField multiline mono value={notes} onChangeText={editNotes} placeholder="Ideas, todos, links…"
          style={styles.notes} textAlignVertical="top" testID="workspace-notes" accessibilityLabel="Notes" />
      ) : null}

      {tab === 'board' && board ? (
        <View style={styles.gap}>
          {board.columns.map(col => (
            <BoardSection key={col.id} title={col.title} count={col.tasks.length} empty="Nothing here" testID={`board-${col.id}`}>
              {col.tasks.map(t => (
                <Row key={t.id} testID={`task-${t.id}`} title={t.title} sub={t.objective || undefined}
                  when={t.criteria_total ? `${t.criteria_met}/${t.criteria_total}` : undefined} />
              ))}
            </BoardSection>
          ))}
        </View>
      ) : null}

      {/* One change's diff, highlighted by its file type. */}
      <Sheet visible={!!diff} onClose={() => setDiff(null)} title={diff ? splitPath(diff.path).name : undefined} full testID="change-diff-sheet"
        footer={diff && diff.status !== 'deleted' ? (
          <Button label="Open file" icon="file" variant="secondary" onPress={() => { const abs = diff.abs; setDiff(null); void openFile(abs); }} testID="change-open-file" />
        ) : undefined}>
        {diff ? (
          <View style={styles.gap}>
            <View style={styles.scmHead}>
              {statusLetter(diff.status)}
              {crumbLine(diff.abs, 'change-diff-crumbs')}
            </View>
            {diff.patch
              ? <DiffView patch={diff.patch} path={diff.path} maxLines={3000} testID="change-diff" />
              : <Text variant="body" tone="ink3">No text changes to show (binary or mode-only).</Text>}
            {diff.truncated ? <Text variant="caption" tone="ink3">Diff truncated.</Text> : null}
          </View>
        ) : null}
      </Sheet>

      <Sheet visible={!!commit} onClose={() => setCommit(null)} title={commit?.subject} full testID="commit-sheet"
        footer={commit ? <Button label="Ask in chat" icon="message-circle" onPress={() => askAbout(commit)} testID="commit-ask" /> : undefined}>
        {commit ? (
          <View style={styles.gap}>
            <Text variant="monoSm" tone="ink3">{`${commit.short} · ${commit.author} · ${commit.date.slice(0, 10)}`}</Text>
            {commit.body ? <Text variant="body">{commit.body}</Text> : null}
            <View accessibilityRole="list" accessibilityLabel="Files in this commit">
              {patchFiles.map(f => {
                const { name, dir } = splitPath(f.path);
                return (
                  <Pressable key={f.path} testID={`commit-file-${f.path}`} onPress={() => setCommitFile(f.path === commitFile ? null : f.path)} scale={false}
                    accessibilityRole="button" accessibilityState={{ selected: f.path === commitFile }}
                    accessibilityLabel={`${f.path}, ${f.added} added, ${f.removed} removed`}
                    style={[styles.fileRow, f.path === commitFile ? { backgroundColor: colors.accent.wash } : null]}>
                    <Icon name={fileIcon(f.path)} size="sm" color={fileTint(colors, f.path)} />
                    <Text variant="body" numberOfLines={1} style={styles.flex}>
                      {name}{dir ? <Text variant="caption" tone="ink3">{`  ${dir}`}</Text> : null}
                    </Text>
                    <View style={[styles.bar, { backgroundColor: colors.sunken }]}>
                      <View style={{ flex: f.added / patchMax, backgroundColor: colors.ok.pigment }} />
                      <View style={{ flex: f.removed / patchMax, backgroundColor: colors.danger.pigment }} />
                      <View style={{ flex: Math.max(0, 1 - (f.added + f.removed) / patchMax) }} />
                    </View>
                    <Text variant="monoSm" tone="ok">{`+${f.added}`}</Text>
                    <Text variant="monoSm" tone="danger">{`−${f.removed}`}</Text>
                  </Pressable>
                );
              })}
            </View>
            {selectedPatch ? <DiffView patch={selectedPatch.patch} path={selectedPatch.path} testID="commit-diff" />
              : patchFiles.length ? <Text variant="caption" tone="ink3">Tap a file to see its changes.</Text> : null}
            {commit.truncated ? <Text variant="caption" tone="ink3">Diff truncated.</Text> : null}
          </View>
        ) : null}
      </Sheet>

      {/* The editor: breadcrumbs, then highlighted code with a gutter; Edit swaps in a plain field. */}
      <Sheet visible={!!file} onClose={() => setFile(null)} title={file ? `${file.path.split('/').pop()}${dirty ? ' ●' : ''}` : undefined}
        full scroll={false} testID="file-viewer"
        headerRight={file && !file.readonly ? (
          <Button label={editing ? 'Done' : 'Edit'} icon={editing ? 'check' : 'pencil'} variant="ghost"
            onPress={() => setEditing(e => !e)} testID="file-edit" />
        ) : undefined}
        footer={file && !file.readonly ? (
          <Button label={dirty ? 'Save' : 'Saved'} disabled={!dirty} onPress={() => void saveFile()} testID="file-save" />
        ) : undefined}>
        {file ? (
          <View style={styles.editor}>
            {crumbLine(file.path, 'file-crumbs')}
            {editing ? (
              <TextField multiline mono value={file.content}
                onChangeText={content => setFile(f => (f ? { ...f, content } : f))}
                autoCapitalize="none" autoCorrect={false} spellCheck={false} textAlignVertical="top"
                style={styles.field} testID="file-content" accessibilityLabel="File contents" />
            ) : <CodeView code={file.content} language={fileLang} testID="file-code" />}
            <View style={[styles.statusBar, { borderTopColor: colors.hairline }]}>
              <Text variant="monoSm" tone="ink3" numberOfLines={1} testID="file-status">
                {[languageLabel(fileLang), `${fileLines} line${fileLines === 1 ? '' : 's'}`,
                  file.readonly ? `read-only${file.why ? `: ${file.why}` : ''}` : dirty ? 'unsaved' : null].filter(Boolean).join('  ·  ')}
              </Text>
            </View>
          </View>
        ) : null}
      </Sheet>
    </PanelPage>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  gap: { gap: spacing.sm },
  notes: { minHeight: 320 },
  editor: { flex: 1, gap: spacing.xs },
  field: { flex: 1, minHeight: 360 },
  crumbs: { paddingHorizontal: spacing.xs, flexShrink: 1 },
  statusBar: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: spacing.xs, paddingHorizontal: spacing.xs },
  treeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 40, paddingRight: spacing.sm, borderRadius: radii.sm },
  guide: { position: 'absolute', top: 0, bottom: 0, width: StyleSheet.hairlineWidth },
  chev: { width: 16, alignItems: 'center' },
  letter: { minWidth: 16, textAlign: 'center' },
  scmHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.xs },
  scmRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 40, paddingHorizontal: spacing.xs, borderRadius: radii.sm },
  scmName: { flex: 1, minWidth: 0 },
  struck: { textDecorationLine: 'line-through' },
  logRow: { flexDirection: 'row', alignItems: 'center', minHeight: ROW_HEIGHT, gap: spacing.sm, borderRadius: radii.sm },
  logMain: { flex: 1, minWidth: 0 },
  logTop: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minWidth: 0 },
  ref: { paddingHorizontal: 6, borderRadius: radii.xs },
  fileRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 40, paddingHorizontal: spacing.xs, borderRadius: radii.sm },
  bar: { flexDirection: 'row', width: 56, height: 4, borderRadius: 2, overflow: 'hidden' },
});
