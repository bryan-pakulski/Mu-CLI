// Sessions and their threads, one drawer (mobile_parity.md §6 Chat; the web rail's session list).
// Opens from the left edge or the header's menu button.
//
//   Sessions  every saved session: ● working, ◆ waiting for you (server awaiting_input), loaded/at rest;
//             long-press (or ⋯) to unload or delete
//   Threads   are not sessions of their own: each lists indented beneath the session it was started
//             from (the server's thread_parent). The open group's threads add their roster status
//             (● running, ◆ awaiting input, ✕ error) and unread count; delete never touches the
//             open or a running thread
// Fleet-chat and job sessions never appear (the server filters them).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import {
  describeSessionLoadError, formatSessionLoadProblem, sessionGroupsApi, sessionsApi,
  type SessionGroupFolder, type SessionGroupsSnapshot, type SessionSummary,
} from '../../api/sessions';
import { Dialog } from '../../ui/Sheet';
import { TextField } from '../../ui/Form';
import { threadsApi, type ThreadStatus, type ThreadSummary } from '../../api/threads';
import { useConnectionStore } from '../../store/connection';
import { forgetTranscripts } from '../../hooks/useChatSession';
import { usePromptStore } from '../../store/prompts';
import { useTheme } from '../../theme/ThemeContext';
import { radii, spacing } from '../../theme/tokens';
import { IconButton } from '../../ui/Button';
import { ActionSheet, StatusSign, type MenuItem } from '../../ui/Mu';
import { SlidePanel, type SlidePanelHandle } from '../SlidePanel';
import { Button } from '../../ui/Button';
import { Text } from '../../ui/Text';
import { Icon } from '../../ui/Icon';
import { Pressable } from '../../ui/Pressable';
import { NewSessionSheet } from '../NewSessionSheet';
import { NewThreadSheet } from '../NewThreadSheet';
import { sortSessions } from '../SessionStatusBadge';
import { relativeTime } from '../../ui/relativeTime';

const ACTIVE_THREAD: ThreadStatus[] = ['running', 'waiting_peer', 'awaiting_approval'];

export function threadSign(status: ThreadStatus): string {
  if (status === 'awaiting_approval') return 'waiting';
  if (status === 'running' || status === 'waiting_peer') return 'active';
  if (status === 'error') return 'failed';
  return 'pending';
}

/** True when the session needs the person: the server's flag, or the open session's local queue. */
export function sessionNeedsYou(session: SessionSummary, active: boolean, needsYou: boolean): boolean {
  return !!session.awaiting_input || (active && needsYou);
}

export function sessionSign(session: SessionSummary, active: boolean, needsYou: boolean): string | undefined {
  if (sessionNeedsYou(session, active, needsYou)) return 'waiting';
  if (session.is_busy) return 'active';
  if (active) return 'done';
  return session.is_loaded ? 'pending' : undefined;
}

/** A thread may be deleted unless it is the open one or still running. */
export function canDeleteThread(thread: ThreadSummary, activeSessionName: string | null): boolean {
  return !!activeSessionName && thread.session_name !== activeSessionName && !ACTIVE_THREAD.includes(thread.status);
}

/** archiveHolder: the session row only carries archived threads into Archive; the session itself is active. */
export type SessionFamily = { session: SessionSummary; threads: SessionSummary[]; archiveHolder?: boolean };

/** Sessions with their threads beneath them (oldest first); a thread whose parent is not listed stands alone. */
export function nestSessions(sessions: readonly SessionSummary[], activeName?: string | null): SessionFamily[] {
  const names = new Set(sessions.map(s => s.name));
  const isThread = (s: SessionSummary) => !!s.thread_parent && names.has(s.thread_parent);
  return sortSessions(sessions.filter(s => !isThread(s)), activeName).map(session => ({
    session,
    threads: sessions.filter(s => isThread(s) && s.thread_parent === session.name)
      .sort((a, b) => (a.thread_created_at || 0) - (b.thread_created_at || 0)),
  }));
}

export type SessionGroup = { key: 'loaded' | 'unloaded' | 'archived'; label: string; families: SessionFamily[] };

/**
 * Loaded families first, then the rest, then Archive. A family is loaded when its session or any
 * thread is. An archived session takes its threads to Archive; a thread archived on its own lists
 * there under its session's name while the session stays active. Empty groups are left out.
 */
/** When a family went to Archive: the session's own time, or its most recently archived thread. */
function archivedWhen(f: SessionFamily): number {
  return Math.max(Number(f.session.archived_at) || 0, ...f.threads.map(t => Number(t.archived_at) || 0));
}

/** When the conversation last moved: the last message, or the file time from older servers. */
export function activeAt(s: { last_active_unix?: number; modified_unix?: number }): number {
  return s.last_active_unix || s.modified_unix || 0;
}

export function groupFamilies(families: readonly SessionFamily[]): SessionGroup[] {
  const active: SessionFamily[] = [];
  const archived: SessionFamily[] = [];
  for (const f of families) {
    if (f.session.archived_at) { archived.push(f); continue; }
    const gone = f.threads.filter(t => !!t.archived_at);
    active.push(gone.length ? { ...f, threads: f.threads.filter(t => !t.archived_at) } : f);
    if (gone.length) archived.push({ session: f.session, threads: gone, archiveHolder: true });
  }
  const live = (f: SessionFamily) => !!f.session.is_loaded || f.threads.some(t => !!t.is_loaded);
  const groups: SessionGroup[] = [
    { key: 'loaded', label: 'Loaded', families: active.filter(live) },
    { key: 'unloaded', label: 'Not loaded', families: active.filter(f => !live(f)) },
    { key: 'archived', label: 'Archive', families: archived.sort((a, b) => archivedWhen(b) - archivedWhen(a)) },
  ];
  return groups.filter(g => g.families.length > 0);
}

/** A family's threads start folded, except the family holding the open session (or one of its threads); the person's choice wins. */
export function familyOpen(family: SessionFamily, activeName: string | null, chosen: Record<string, boolean>): boolean {
  const pick = chosen[family.session.name];
  if (pick !== undefined) return pick;
  return family.session.name === activeName || family.threads.some(t => t.name === activeName);
}

/** One line of the person-made groups: a folder, or a session (with its threads) inside one. */
export type FolderRow =
  | { kind: 'folder'; folder: SessionGroupFolder; depth: number; count: number }
  | { kind: 'family'; family: SessionFamily; depth: number };

const NO_FOLDERS: SessionGroupsSnapshot = { groups: [], members: {} };

/** The group a session lists in, when that group still exists. */
export function folderOf(snapshot: SessionGroupsSnapshot, name: string): string | null {
  const id = snapshot.members[name];
  return id && snapshot.groups.some(g => g.id === id) ? id : null;
}

/** A group's place as "outer / inner" (move menus name groups by path). */
export function folderPath(snapshot: SessionGroupsSnapshot, id: string): string {
  const parts: string[] = [];
  let at: SessionGroupFolder | undefined = snapshot.groups.find(g => g.id === id);
  while (at && parts.length <= snapshot.groups.length) {
    parts.unshift(at.name);
    const parent = at.parent;
    at = parent ? snapshot.groups.find(g => g.id === parent) : undefined;
  }
  return parts.join(' / ');
}

/** A group and every group inside it (a group can't move into these). */
export function folderAndDescendants(snapshot: SessionGroupsSnapshot, id: string): Set<string> {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of snapshot.groups) {
      if (g.parent && out.has(g.parent) && !out.has(g.id)) { out.add(g.id); grew = true; }
    }
  }
  return out;
}

/**
 * Groups depth-first, each followed by its sessions; a folded group hides what is inside it.
 * `families` are the active (not archived) families; counts include nested groups.
 */
export function folderRows(snapshot: SessionGroupsSnapshot, families: readonly SessionFamily[], folded: Record<string, boolean>): FolderRow[] {
  const ids = new Set(snapshot.groups.map(g => g.id));
  const parentOf = (g: SessionGroupFolder) => (g.parent && ids.has(g.parent) ? g.parent : null);
  const inside = (id: string) => families.filter(f => folderOf(snapshot, f.session.name) === id);
  const children = (parent: string | null) => snapshot.groups.filter(g => parentOf(g) === parent);
  const total = (id: string): number => inside(id).length + children(id).reduce((n, c) => n + total(c.id), 0);
  const rows: FolderRow[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const folder of children(parent)) {
      rows.push({ kind: 'folder', folder, depth, count: total(folder.id) });
      if (folded[folder.id]) continue;
      walk(folder.id, depth + 1);
      for (const family of inside(folder.id)) rows.push({ kind: 'family', family, depth: depth + 1 });
    }
  };
  walk(null, 0);
  return rows;
}

function FolderHead({ folder, depth, count, open, onToggle, onMenu }: {
  folder: SessionGroupFolder; depth: number; count: number; open: boolean; onToggle: () => void; onMenu: () => void;
}) {
  const { colors } = useTheme();
  return (
    <View style={[styles.folderHead, { paddingLeft: depth * spacing.md }]}>
      <Pressable testID={`folder-${folder.id}`} accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={`${folder.name} group, ${count} session${count === 1 ? '' : 's'}`}
        accessibilityHint="Long-press for group options"
        onPress={onToggle} onLongPress={onMenu} style={styles.folderBody}>
        <View style={styles.twisty}><Icon name={open ? 'chevron-down' : 'chevron-right'} size="sm" color={colors.ink3} /></View>
        <Icon name="folder" size="sm" color={colors.ink2} />
        <Text variant="body" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>{folder.name}</Text>
        <Text variant="caption" numeric style={{ color: colors.ink3 }}>{String(count)}</Text>
      </Pressable>
      <IconButton icon="more-horizontal" label={`More for ${folder.name}`} onPress={onMenu} testID={`folder-more-${folder.id}`} />
    </View>
  );
}

function GroupHead({ group, open, onToggle }: { group: SessionGroup; open: boolean; onToggle: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable testID={`drawer-group-${group.key}`} accessibilityRole="button" accessibilityState={{ expanded: open }}
      accessibilityLabel={`${group.label}, ${group.families.length} session${group.families.length === 1 ? '' : 's'}`}
      onPress={onToggle} style={styles.groupHead}>
      <View style={styles.twisty}><Icon name={open ? 'chevron-down' : 'chevron-right'} size="sm" color={colors.ink3} /></View>
      <Text variant="eyebrow" style={{ flex: 1, color: colors.ink3 }}>{group.label}</Text>
      <Text variant="caption" numeric style={{ color: colors.ink3 }}>{String(group.families.length)}</Text>
    </Pressable>
  );
}

/** One drawer line: fold arrow slot, status sign, name over a single line of detail. */
function DrawerRow({ testID, status, title, sub, when, selected, thread, toggle, accessibilityLabel, onPress, onLongPress }: {
  testID: string; status?: string; title: string; sub?: string; when?: string; selected?: boolean; thread?: boolean;
  toggle?: React.ReactNode; accessibilityLabel: string; onPress: () => void; onLongPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <View testID={testID} style={[styles.item, thread ? styles.itemThread : null, selected ? { backgroundColor: colors.sunken } : null]}>
      <View style={styles.twisty}>{toggle}</View>
      <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ selected: !!selected }}
        onPress={onPress} onLongPress={onLongPress} style={styles.itemBody}>
        <View style={styles.sign}>{status ? <StatusSign status={status} size={12} /> : null}</View>
        <View style={styles.itemText}>
          <Text variant="body" numberOfLines={1} style={{ color: colors.ink }}>{title}</Text>
          {sub ? <Text variant="caption" numberOfLines={1} style={{ color: colors.ink3 }}>{sub}</Text> : null}
        </View>
        {when ? <Text variant="caption" numeric style={{ color: colors.ink3 }}>{when}</Text> : null}
      </Pressable>
    </View>
  );
}

export function SessionsDrawer({ visible, onClose, onOpen, panelRef, createRequestToken = 0 }: {
  visible: boolean;
  onClose: () => void;
  /** An edge swipe left the drawer open. */
  onOpen?: () => void;
  /** Lets the screen's edge swipe drive the drawer while the finger moves. */
  panelRef?: React.Ref<SlidePanelHandle>;
  createRequestToken?: number;
}) {
  const { colors } = useTheme();
  const { activeSessionName, setActiveSession, setActiveProviderModel } = useConnectionStore();
  const needsYou = usePromptStore(s => s.queue.length > 0);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [createSession, setCreateSession] = useState(false);
  const [createThread, setCreateThread] = useState(false);
  const [menu, setMenu] = useState<{ title: string; items: MenuItem[] } | null>(null);
  // Folded groups (both open by default) and the person's per-family thread choices.
  const [foldedGroups, setFoldedGroups] = useState<Record<string, boolean>>({});
  // Person-made groups (folders that nest), which of them are folded, and the name prompt.
  const [folders, setFolders] = useState<SessionGroupsSnapshot>(NO_FOLDERS);
  const [foldedFolders, setFoldedFolders] = useState<Record<string, boolean>>({});
  const [naming, setNaming] = useState<{ title: string; value: string; save: (name: string) => Promise<unknown> } | null>(null);
  const [namingBusy, setNamingBusy] = useState(false);
  const [familyChoice, setFamilyChoice] = useState<Record<string, boolean>>({});

  // One list request at a time: a slow server never has polls stacked behind each other.
  const listRequest = useRef<AbortController | null>(null);
  const threadRequest = useRef<AbortController | null>(null);
  const load = useCallback(async (spinner = true) => {
    if (listRequest.current && !spinner) return;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    if (spinner) setLoading(true);

    // Thread badges are optional. A slow roster must never hold up the session rows.
    const current = useConnectionStore.getState().activeSessionName;
    if (current && !threadRequest.current) {
      const roster = new AbortController();
      threadRequest.current = roster;
      void threadsApi.list(current, { timeoutMs: 8_000, signal: roster.signal })
        .then(result => {
          if (!roster.signal.aborted) setThreads(result.threads);
        })
        .catch(() => { /* Keep the last badges until the next poll. */ })
        .finally(() => {
          if (threadRequest.current === roster) threadRequest.current = null;
        });
    }
    try {
      // Groups only organise the list: a server without them (or a failed read) keeps the list flat.
      const [list, groupSnapshot] = await Promise.all([
        sessionsApi.list({ timeoutMs: 8_000, signal: controller.signal }),
        sessionGroupsApi.list({ timeoutMs: 8_000, signal: controller.signal }).catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      setSessions(list.sessions);
      if (groupSnapshot) setFolders(groupSnapshot);
      setError(null);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (listRequest.current === controller) {
        listRequest.current = null;
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!visible) return undefined;
    setThreads([]);
    void load();
    // The list only refreshes while the app is in front.
    const poll = setInterval(() => { if (AppState.currentState !== 'background' && AppState.currentState !== 'inactive') void load(false); }, 3_000);
    return () => {
      clearInterval(poll);
      listRequest.current?.abort();
      listRequest.current = null;
      threadRequest.current?.abort();
      threadRequest.current = null;
    };
  }, [activeSessionName, load, visible]);

  useEffect(() => { if (createRequestToken > 0) setCreateSession(true); }, [createRequestToken]);

  const open = async (name: string) => {
    if (name === activeSessionName) { onClose(); return; }
    if (switching) return;
    const session = sessions.find(s => s.name === name);
    if (session?.is_loaded) {
      // A loaded session opens at once: every request names its session, so the server's focus
      // pointer follows in the background.
      const previous = activeSessionName;
      setActiveSession(name);
      onClose();
      void (async () => {
        try {
          try {
            await sessionsApi.focus(name, { timeoutMs: 8_000 });
          } catch {
            // Unloaded since the list was read: load it instead.
            await sessionsApi.load(name, undefined, undefined, { timeoutMs: 30_000 });
          }
        } catch (cause) {
          if (useConnectionStore.getState().activeSessionName === name) setActiveSession(previous);
          const problem = describeSessionLoadError(cause);
          Alert.alert(problem.title, formatSessionLoadProblem(problem));
        }
      })();
      return;
    }
    // Loading takes a while: the drawer stays open on the row's “Opening…” until it is ready.
    setSwitching(name);
    try {
      await sessionsApi.load(name, undefined, undefined, { timeoutMs: 30_000 });
      setActiveSession(name);
      onClose();
    } catch (cause) {
      const problem = describeSessionLoadError(cause);
      Alert.alert(problem.title, formatSessionLoadProblem(problem));
    } finally {
      setSwitching(null);
    }
  };

  const unload = (session: SessionSummary) => {
    Alert.alert('Unload session?', `Unload “${session.name}” from memory? Its history stays saved.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Unload', onPress: async () => {
        await sessionsApi.unload(session.name);
        if (activeSessionName === session.name) { setActiveSession(null); setActiveProviderModel(null, null); onClose(); }
        void load();
      } },
    ]);
  };

  const remove = (session: SessionSummary) => {
    Alert.alert('Delete session?', `Permanently delete “${session.name}”?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => { await sessionsApi.delete(session.name); forgetTranscripts(session.name); void load(); } },
    ]);
  };

  // The open group's roster entry for a thread row (status, unread, its coordination id).
  const rosterFor = (session: SessionSummary) => threads.find(t => t.session_name === session.name);
  const threadDeleteBlock = (session: SessionSummary): string | null => {
    const roster = rosterFor(session);
    if (session.name === activeSessionName) return 'This is the open thread';
    if (session.is_busy || (roster && !canDeleteThread(roster, activeSessionName))) return 'The thread is still running';
    return null;
  };

  const removeThread = (session: SessionSummary) => {
    if (threadDeleteBlock(session)) return;
    const roster = rosterFor(session);
    Alert.alert('Delete thread?', `Permanently delete “${session.thread_title || session.name}” and its conversation?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => {
        try {
          if (session.is_loaded) await sessionsApi.unload(session.name);
          if (roster && activeSessionName) await threadsApi.remove(roster.thread_id, activeSessionName, { timeoutMs: 12_000 });
          else await sessionsApi.delete(session.name);
          forgetTranscripts(session.name);
          void load();
        } catch (cause) {
          Alert.alert('Thread could not be deleted', cause instanceof Error ? cause.message : String(cause));
        }
      } },
    ]);
  };

  const setArchived = async (session: SessionSummary, archived: boolean) => {
    setMenu(null);
    try {
      await (archived ? sessionsApi.archive(session.name) : sessionsApi.unarchive(session.name));
      if (archived && activeSessionName === session.name) { setActiveSession(null); setActiveProviderModel(null, null); }
      void load();
    } catch (cause) {
      Alert.alert(archived ? 'Could not archive' : 'Could not restore', cause instanceof Error ? cause.message : String(cause));
    }
  };

  const archiveItem = (session: SessionSummary, what: string) => session.archived_at
    ? { key: 'restore', label: 'Restore', icon: 'archive' as const, onPress: () => { void setArchived(session, false); } }
    : { key: 'archive', label: `Archive ${what}`, icon: 'archive' as const, disabled: !!session.is_busy, reason: session.is_busy ? 'A turn is running' : undefined,
        onPress: () => { void setArchived(session, true); } };

  // Groups: every change returns the whole snapshot, so the list re-renders from it.
  const groupChange = async (what: string, call: () => Promise<SessionGroupsSnapshot>) => {
    try {
      setFolders(await call());
    } catch (cause) {
      Alert.alert(`Could not ${what}`, cause instanceof Error ? cause.message : String(cause));
    }
  };
  const askName = (title: string, value: string, save: (name: string) => Promise<unknown>) => {
    setMenu(null);
    setNaming({ title, value, save });
  };
  const saveName = async () => {
    if (!naming || !naming.value.trim()) return;
    setNamingBusy(true);
    try {
      await naming.save(naming.value.trim());
      setNaming(null);
    } finally {
      setNamingBusy(false);
    }
  };

  // "Move to …" choices: top level plus every group except `skip` (a group can't hold itself).
  const moveChoices = (current: string | null, skip: Set<string>, move: (to: string | null) => Promise<SessionGroupsSnapshot>, what: string): MenuItem[] => {
    const choices = [{ id: null as string | null, label: 'No group' },
      ...folders.groups.filter(g => !skip.has(g.id)).map(g => ({ id: g.id as string | null, label: folderPath(folders, g.id) }))]
      .sort((a, b) => (a.id === null ? -1 : b.id === null ? 1 : a.label.localeCompare(b.label)));
    return choices.map(choice => ({
      key: `to-${choice.id ?? 'none'}`, label: choice.label, icon: choice.id ? 'folder' as const : 'arrow-up' as const,
      disabled: choice.id === current, reason: choice.id === current ? 'Already here' : undefined,
      onPress: () => { setMenu(null); void groupChange(what, () => move(choice.id)); },
    }));
  };
  const moveSessionMenu = (session: SessionSummary) => setMenu({ title: `Move ${session.name}`, items: [
    ...moveChoices(folderOf(folders, session.name), new Set(), to => sessionGroupsApi.assign([session.name], to), 'move the session'),
    { key: 'new-group', label: 'New group…', icon: 'plus', onPress: () => askName('New group', '', async name => {
      const created = await sessionGroupsApi.create(name);
      const made = created.groups.find(g => !folders.groups.some(old => old.id === g.id));
      setFolders(made ? await sessionGroupsApi.assign([session.name], made.id) : created);
    }) },
  ] });
  const folderMenu = (folder: SessionGroupFolder) => setMenu({ title: folder.name, items: [
    { key: 'rename', label: 'Rename', icon: 'pencil', onPress: () => askName('Rename group', folder.name, async name => setFolders(await sessionGroupsApi.rename(folder.id, name))) },
    { key: 'subgroup', label: 'New group inside', icon: 'folder', onPress: () => askName(`New group in ${folder.name}`, '', async name => setFolders(await sessionGroupsApi.create(name, folder.id))) },
    { key: 'move', label: 'Move to…', icon: 'arrow-up', onPress: () => setMenu({ title: `Move ${folder.name}`,
      items: moveChoices(folder.parent, folderAndDescendants(folders, folder.id), to => sessionGroupsApi.move(folder.id, to), 'move the group') }) },
    { key: 'delete', label: 'Delete group', icon: 'trash-2', tone: 'danger', onPress: () => {
      setMenu(null);
      Alert.alert(`Delete ${folder.name}?`, 'Its sessions and groups move up a level. No session is deleted.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete group', style: 'destructive', onPress: () => void groupChange('delete the group', () => sessionGroupsApi.remove(folder.id)) },
      ]);
    } },
  ] });

  const sessionMenu = (session: SessionSummary) => setMenu({ title: session.name, items: [
    { key: 'move', label: 'Move to group…', icon: 'folder', onPress: () => moveSessionMenu(session) },
    { key: 'unload', label: 'Unload', icon: 'circle-minus', disabled: !session.is_loaded, reason: 'Not loaded', onPress: () => { setMenu(null); unload(session); } },
    archiveItem(session, 'session'),
    { key: 'delete', label: 'Delete', icon: 'trash-2', tone: 'danger', onPress: () => { setMenu(null); remove(session); } },
  ] });

  const threadMenu = (session: SessionSummary) => setMenu({ title: session.thread_title || session.name, items: [
    { key: 'unload', label: 'Unload', icon: 'circle-minus', disabled: !session.is_loaded, reason: 'Not loaded', onPress: () => { setMenu(null); unload(session); } },
    archiveItem(session, 'thread'),
    { key: 'delete', label: 'Delete thread', icon: 'trash-2', tone: 'danger', disabled: !!threadDeleteBlock(session),
      reason: threadDeleteBlock(session) || undefined, onPress: () => { setMenu(null); removeThread(session); } },
  ] });

  const families = nestSessions(sessions, activeSessionName);
  // Sessions in a person-made group list under it; Loaded / Not loaded / Archive hold the rest.
  const grouped = groupFamilies(families);
  const activeFamilies = grouped.filter(g => g.key !== 'archived').flatMap(g => g.families);
  const folderList = folderRows(folders, activeFamilies, foldedFolders);
  const groups = grouped
    .map(g => (g.key === 'archived' ? g : { ...g, families: g.families.filter(f => !folderOf(folders, f.session.name)) }))
    .filter(g => g.families.length);

  const toggleFamily = (entry: SessionFamily) => {
    const open_ = familyOpen(entry, activeSessionName, familyChoice);
    setFamilyChoice(current => ({ ...current, [entry.session.name]: !open_ }));
  };

  // One session row, then its threads when the family is unfolded.
  const familyRows = (entry: SessionFamily) => {
    const { session, threads: family } = entry;
    const active = session.name === activeSessionName;
    const waiting = sessionNeedsYou(session, active, needsYou);
    const threadsOpen = family.length > 0 && familyOpen(entry, activeSessionName, familyChoice);
    const toggle = family.length ? (
      <Pressable testID={`threads-toggle-${session.name}`} accessibilityRole="button" accessibilityState={{ expanded: threadsOpen }}
        accessibilityLabel={`${threadsOpen ? 'Hide' : 'Show'} threads of ${session.name}`}
        onPress={() => toggleFamily(entry)} style={styles.twistyButton}>
        <Icon name={threadsOpen ? 'chevron-down' : 'chevron-right'} size="sm" color={colors.ink3} />
      </Pressable>
    ) : null;
    // The group already says loaded or not; the detail line carries only what differs.
    const state = waiting ? 'needs you' : session.is_busy ? 'working' : '';
    const rows = [
      <DrawerRow key={session.name} testID={`session-${session.name}`} status={sessionSign(session, active, needsYou)}
        title={session.name} toggle={toggle} selected={active} when={relativeTime(activeAt(session)) || undefined}
        sub={switching === session.name ? 'Opening…' : [session.session_type || 'workspace', family.length ? `${family.length} thread${family.length === 1 ? '' : 's'}` : '', state].filter(Boolean).join(' · ')}
        accessibilityLabel={`${session.name}${active ? ', open' : ''}${waiting ? ', needs you' : session.is_busy ? ', working' : ''}`}
        onPress={() => void open(session.name)} onLongPress={() => sessionMenu(session)} />,
    ];
    if (!threadsOpen) return rows;
    return [...rows, ...family.map(child => {
      const roster = rosterFor(child);
      const open_ = child.name === activeSessionName;
      const childWaiting = sessionNeedsYou(child, open_, needsYou);
      const title = child.thread_title || child.name;
      const childState = roster ? roster.status.replace(/_/g, ' ') : childWaiting ? 'needs you' : child.is_busy ? 'working' : '';
      const unread = roster?.unread_count || 0;
      return (
        <DrawerRow key={child.name} testID={`thread-${child.name}`} thread
          status={roster && !childWaiting ? threadSign(roster.status) : sessionSign(child, open_, needsYou)}
          title={title} selected={open_}
          when={[unread > 0 ? `${unread} new` : '', relativeTime(activeAt(child))].filter(Boolean).join(' · ') || undefined}
          sub={switching === child.name ? 'Opening…' : [childState, roster?.current_goal].filter(Boolean).join(' · ')}
          accessibilityLabel={`${title}, thread of ${session.name}${open_ ? ', open' : ''}${childState ? `, ${childState}` : ''}${unread ? `, ${unread} unread` : ''}`}
          onPress={() => void open(child.name)} onLongPress={() => threadMenu(child)} />
      );
    })];
  };

  return (
    <>
      <SlidePanel ref={panelRef} side="left" visible={visible} onClose={onClose} onOpen={onOpen} label="Conversations" testID="sessions-drawer">
          <View style={styles.drawer}>
            <View style={[styles.head, { borderBottomColor: colors.hairline }]}>
              <Text variant="title3" accessibilityRole="header" style={{ flex: 1 }}>Conversations</Text>
              <IconButton icon="plus" label={activeSessionName ? 'New thread' : 'New session'} onPress={() => (activeSessionName ? setCreateThread(true) : setCreateSession(true))} testID="drawer-new" />
              <IconButton icon="x" label="Close conversations" onPress={onClose} />
            </View>
            <ScrollView contentContainerStyle={styles.list}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void load(); }} />}>
              {/* Person-made groups first (they nest), then loaded sessions, a hairline, then the rest. */}
              {folderList.map(row => (row.kind === 'folder' ? (
                <FolderHead key={`folder-${row.folder.id}`} folder={row.folder} depth={row.depth} count={row.count}
                  open={!foldedFolders[row.folder.id]}
                  onToggle={() => setFoldedFolders(current => ({ ...current, [row.folder.id]: !current[row.folder.id] }))}
                  onMenu={() => folderMenu(row.folder)} />
              ) : (
                <View key={`in-${row.family.session.name}`} style={{ paddingLeft: row.depth * spacing.base }}>
                  {familyRows(row.family)}
                </View>
              )))}
              {groups.map((group, groupIndex) => {
                const groupOpen = !foldedGroups[group.key];
                return (
                  <View key={group.key} style={groupIndex > 0 || folderList.length ? [styles.divider, { borderTopColor: colors.hairline }] : null}>
                    <GroupHead group={group} open={groupOpen}
                      onToggle={() => setFoldedGroups(current => ({ ...current, [group.key]: groupOpen }))} />
                    {groupOpen ? group.families.flatMap(familyRows) : null}
                  </View>
                );
              })}
              {!groups.length && !folderList.length ? <Text variant="caption" style={[styles.empty, { color: colors.ink3 }]}>{loading ? 'Loading sessions…' : error || 'No saved sessions'}</Text> : null}
              {error ? <Button variant="ghost" label="Retry" onPress={() => void load()} /> : null}
              <View style={styles.footer}>
                <Button variant="ghost" icon="plus" label="New session" onPress={() => setCreateSession(true)} testID="drawer-new-session" />
                <Button variant="ghost" icon="folder" label="New group" testID="drawer-new-group"
                  onPress={() => askName('New group', '', async name => setFolders(await sessionGroupsApi.create(name)))} />
              </View>
            </ScrollView>
          </View>
      </SlidePanel>
      <ActionSheet visible={!!menu} onClose={() => setMenu(null)} title={menu?.title} items={menu?.items || []} />
      <Dialog visible={!!naming} onClose={() => setNaming(null)} title={naming?.title || 'Group'} testID="group-name"
        footer={<Button label={namingBusy ? 'Saving…' : 'Save'} disabled={namingBusy || !naming?.value.trim()} onPress={() => void saveName()} testID="group-name-save" />}>
        <TextField accessibilityLabel="Group name" placeholder="Group name" value={naming?.value || ''} autoFocus maxLength={80} testID="group-name-input"
          onChangeText={value => setNaming(current => (current ? { ...current, value } : current))}
          onSubmitEditing={() => void saveName()} />
      </Dialog>
      <NewSessionSheet visible={createSession} onClose={() => setCreateSession(false)}
        onCreated={session => { setActiveSession(session.name); setActiveProviderModel(session.provider, session.model); setCreateSession(false); onClose(); }} />
      <NewThreadSheet visible={createThread} parentSessionName={activeSessionName} onClose={() => setCreateThread(false)}
        onCreated={thread => { setActiveSession(thread.session_name); setCreateThread(false); onClose(); }} />
    </>
  );
}

const styles = StyleSheet.create({
  drawer: { flex: 1, paddingTop: spacing.sm },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.base, paddingBottom: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth },
  list: { paddingHorizontal: spacing.sm, paddingTop: spacing.sm, paddingBottom: spacing['2xl'] },
  groupHead: { flexDirection: 'row', alignItems: 'center', minHeight: 36, paddingRight: spacing.sm },
  folderHead: { flexDirection: 'row', alignItems: 'center', minHeight: 44 },
  folderBody: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  divider: { marginTop: spacing.sm, paddingTop: spacing.xs, borderTopWidth: StyleSheet.hairlineWidth },
  // Threads indent one arrow slot, so their sign sits under the session's name.
  item: { flexDirection: 'row', alignItems: 'center', borderRadius: radii.md },
  itemThread: { paddingLeft: spacing.lg },
  twisty: { width: 28, alignItems: 'center', justifyContent: 'center' },
  twistyButton: { width: 28, height: 40, alignItems: 'center', justifyContent: 'center' },
  itemBody: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 48, paddingVertical: spacing.xs, paddingRight: spacing.sm },
  itemText: { flex: 1, minWidth: 0 },
  sign: { width: 14, alignItems: 'center' },
  empty: { paddingVertical: spacing.sm, paddingHorizontal: spacing.sm },
  footer: { marginTop: spacing.base, alignItems: 'flex-start' },
});
