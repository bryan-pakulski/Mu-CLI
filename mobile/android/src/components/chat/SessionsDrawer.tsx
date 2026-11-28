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
import { describeSessionLoadError, formatSessionLoadProblem, sessionsApi, type SessionSummary } from '../../api/sessions';
import { threadsApi, type ThreadStatus, type ThreadSummary } from '../../api/threads';
import { useConnectionStore } from '../../store/connection';
import { forgetTranscripts } from '../../hooks/useChatSession';
import { usePromptStore } from '../../store/prompts';
import { useTheme } from '../../theme/ThemeContext';
import { spacing } from '../../theme/tokens';
import { IconButton } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { ActionSheet, BoardSection, Row, type MenuItem } from '../../ui/Mu';
import { SlidePanel, type SlidePanelHandle } from '../SlidePanel';
import { Button } from '../../ui/Button';
import { Text } from '../../ui/Text';
import { Icon } from '../../ui/Icon';
import { Pressable } from '../../ui/Pressable';
import { NewSessionSheet } from '../NewSessionSheet';
import { NewThreadSheet } from '../NewThreadSheet';
import { sortSessions } from '../SessionStatusBadge';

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

export type SessionFamily = { session: SessionSummary; threads: SessionSummary[] };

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

export type SessionGroup = { key: 'loaded' | 'unloaded'; label: string; families: SessionFamily[] };

/** Loaded families first, then the rest; a family is loaded when its session or any thread is. Empty groups are left out. */
export function groupFamilies(families: readonly SessionFamily[]): SessionGroup[] {
  const live = (f: SessionFamily) => !!f.session.is_loaded || f.threads.some(t => !!t.is_loaded);
  const groups: SessionGroup[] = [
    { key: 'loaded', label: 'Loaded', families: families.filter(live) },
    { key: 'unloaded', label: 'Not loaded', families: families.filter(f => !live(f)) },
  ];
  return groups.filter(g => g.families.length > 0);
}

/** A family's threads start folded, except the family holding the open session (or one of its threads); the person's choice wins. */
export function familyOpen(family: SessionFamily, activeName: string | null, chosen: Record<string, boolean>): boolean {
  const pick = chosen[family.session.name];
  if (pick !== undefined) return pick;
  return family.session.name === activeName || family.threads.some(t => t.name === activeName);
}

function GroupHead({ group, open, onToggle }: { group: SessionGroup; open: boolean; onToggle: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable testID={`drawer-group-${group.key}`} accessibilityRole="button" accessibilityState={{ expanded: open }}
      accessibilityLabel={`${group.label}, ${group.families.length} session${group.families.length === 1 ? '' : 's'}`}
      onPress={onToggle} style={styles.groupHead}>
      <Icon name={open ? 'chevron-down' : 'chevron-right'} size="sm" color={colors.ink3} />
      <Text variant="label" style={{ flex: 1, color: colors.ink2 }}>{group.label}</Text>
      <Text variant="caption" style={{ color: colors.ink3 }}>{String(group.families.length)}</Text>
    </Pressable>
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
  const [familyChoice, setFamilyChoice] = useState<Record<string, boolean>>({});

  // One list request at a time: a slow server never has polls stacked behind each other.
  const loadingRef = useRef(false);
  const load = useCallback(async (spinner = true) => {
    if (loadingRef.current && !spinner) return;
    loadingRef.current = true;
    try {
      if (spinner) setLoading(true);
      const current = useConnectionStore.getState().activeSessionName;
      const [list, threadList] = await Promise.all([
        sessionsApi.list({ timeoutMs: 8_000 }),
        current ? threadsApi.list(current, { timeoutMs: 8_000 }).catch(() => null) : Promise.resolve(null),
      ]);
      setSessions(list.sessions);
      setThreads(threadList?.threads || []);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      loadingRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!visible) return undefined;
    void load();
    // The list only refreshes while the app is in front.
    const poll = setInterval(() => { if (AppState.currentState !== 'background' && AppState.currentState !== 'inactive') void load(false); }, 3_000);
    return () => clearInterval(poll);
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

  const sessionMenu = (session: SessionSummary) => setMenu({ title: session.name, items: [
    { key: 'unload', label: 'Unload', icon: 'circle-minus', disabled: !session.is_loaded, reason: 'Not loaded', onPress: () => { setMenu(null); unload(session); } },
    { key: 'delete', label: 'Delete', icon: 'trash-2', tone: 'danger', onPress: () => { setMenu(null); remove(session); } },
  ] });

  const threadMenu = (session: SessionSummary) => setMenu({ title: session.thread_title || session.name, items: [
    { key: 'unload', label: 'Unload', icon: 'circle-minus', disabled: !session.is_loaded, reason: 'Not loaded', onPress: () => { setMenu(null); unload(session); } },
    { key: 'delete', label: 'Delete thread', icon: 'trash-2', tone: 'danger', disabled: !!threadDeleteBlock(session),
      reason: threadDeleteBlock(session) || undefined, onPress: () => { setMenu(null); removeThread(session); } },
  ] });

  const families = nestSessions(sessions, activeSessionName);
  const groups = groupFamilies(families);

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
      <IconButton icon={threadsOpen ? 'chevron-down' : 'chevron-right'} testID={`threads-toggle-${session.name}`}
        label={`${threadsOpen ? 'Hide' : 'Show'} threads of ${session.name}`} onPress={() => toggleFamily(entry)} />
    ) : null;
    const rows = [
      <Row key={session.name} testID={`session-${session.name}`} status={sessionSign(session, active, needsYou)}
        title={session.name}
        sub={switching === session.name ? 'Opening…' : [session.session_type || 'workspace', family.length ? `${family.length} thread${family.length === 1 ? '' : 's'}` : '', waiting ? 'needs you' : session.is_busy ? 'working' : session.is_loaded ? 'loaded' : ''].filter(Boolean).join(' · ')}
        selected={active}
        accessibilityLabel={`${session.name}${active ? ', open' : ''}${waiting ? ', needs you' : session.is_busy ? ', working' : ''}`}
        onPress={() => void open(session.name)} onLongPress={() => sessionMenu(session)}
        actions={active || toggle ? <View style={styles.rowActions}>{active ? <Chip variant="meta">open</Chip> : null}{toggle}</View> : undefined} />,
    ];
    if (!threadsOpen) return rows;
    return [...rows, ...family.map(child => {
      const roster = rosterFor(child);
      const open_ = child.name === activeSessionName;
      const childWaiting = sessionNeedsYou(child, open_, needsYou);
      const title = child.thread_title || child.name;
      const state = roster ? roster.status.replace(/_/g, ' ') : childWaiting ? 'needs you' : child.is_busy ? 'working' : child.is_loaded ? 'loaded' : '';
      const unread = roster?.unread_count || 0;
      return (
        <Row key={child.name} testID={`thread-${child.name}`} style={styles.thread}
          status={roster && !childWaiting ? threadSign(roster.status) : sessionSign(child, open_, needsYou)}
          title={title}
          sub={switching === child.name ? 'Opening…' : ['thread', state, roster?.current_goal].filter(Boolean).join(' · ')}
          when={unread > 0 ? `${unread} new` : undefined}
          selected={open_}
          accessibilityLabel={`${title}, thread of ${session.name}${open_ ? ', open' : ''}${state ? `, ${state}` : ''}${unread ? `, ${unread} unread` : ''}`}
          onPress={() => void open(child.name)} onLongPress={() => threadMenu(child)}
          actions={open_ ? <Chip variant="meta">open</Chip> : undefined} />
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
              {/* Loaded sessions first, a divider, then the rest; each group and each session's threads fold. */}
              <BoardSection title="Sessions" count={families.length} empty={loading ? undefined : error || 'No saved sessions'} testID="drawer-sessions"
                right={<IconButton icon="plus" label="New session" onPress={() => setCreateSession(true)} />}>
                {groups.flatMap((group, groupIndex) => {
                  const groupOpen = !foldedGroups[group.key];
                  const head = (
                    <View key={`group-${group.key}`} style={groupIndex > 0 ? [styles.divider, { borderTopColor: colors.hairlineStrong }] : null}>
                      <GroupHead group={group} open={groupOpen}
                        onToggle={() => setFoldedGroups(current => ({ ...current, [group.key]: groupOpen }))} />
                    </View>
                  );
                  return groupOpen ? [head, ...group.families.flatMap(familyRows)] : [head];
                })}
              </BoardSection>
              {error ? <Button variant="ghost" label="Retry" onPress={() => void load()} /> : null}
            </ScrollView>
          </View>
      </SlidePanel>
      <ActionSheet visible={!!menu} onClose={() => setMenu(null)} title={menu?.title} items={menu?.items || []} />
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
  list: { padding: spacing.base, paddingBottom: spacing['2xl'] },
  thread: { marginLeft: spacing.lg },
  rowActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  groupHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 40, paddingHorizontal: spacing.xs },
  divider: { marginTop: spacing.sm, paddingTop: spacing.xs, borderTopWidth: 1 },
});
