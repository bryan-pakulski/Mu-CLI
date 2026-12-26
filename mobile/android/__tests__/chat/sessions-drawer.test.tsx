// Sessions and threads in one drawer (mobile_parity.md §6 Chat): threads list beneath the session
// they were started from, never as sessions of their own; signs for running / needs you / failed,
// unread counts, opening loads or focuses, and a thread is never deletable while it is the open one
// or still running.
import React from 'react';
import { Alert, AppState } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

jest.mock('../../src/api/sessions', () => ({
  ...jest.requireActual('../../src/api/sessions'),
  sessionsApi: { list: jest.fn(), load: jest.fn(), focus: jest.fn(), unload: jest.fn(), delete: jest.fn() },
  sessionGroupsApi: { list: jest.fn(), create: jest.fn(), rename: jest.fn(), move: jest.fn(), remove: jest.fn(), assign: jest.fn() },
}));
jest.mock('../../src/api/threads', () => ({ threadsApi: { list: jest.fn(), remove: jest.fn() } }));
jest.mock('../../src/components/NewSessionSheet', () => ({ NewSessionSheet: () => null }));
jest.mock('../../src/components/NewThreadSheet', () => ({ NewThreadSheet: () => null }));

import { sessionGroupsApi, sessionsApi } from '../../src/api/sessions';
import { threadsApi } from '../../src/api/threads';
import { SessionsDrawer, canDeleteThread, groupFamilies, nestSessions, sessionSign, threadSign } from '../../src/components/chat/SessionsDrawer';
import { useConnectionStore } from '../../src/store/connection';
import { usePromptStore } from '../../src/store/prompts';
import { ThemeProvider } from '../../src/theme/ThemeContext';

const sessions = sessionsApi as unknown as Record<string, jest.Mock>;
const threads = threadsApi as unknown as Record<string, jest.Mock>;
const folders = sessionGroupsApi as unknown as Record<string, jest.Mock>;
const thread = (id: string, session_name: string, status: string, unread = 0) => ({
  thread_id: id, session_name, title: session_name, status, current_goal: '', run_origin: '', runtime_id: '', last_seen: 0, created_at: 0, updated_at: 0, unread_count: unread, claimed_paths: [],
});

beforeEach(() => {
  jest.clearAllMocks();
  useConnectionStore.setState({ activeSessionName: 'main', isConnected: true } as never);
  usePromptStore.setState({ queue: [{ id: 'p', shape: 'tool_approval' }] as never });
  sessions.list.mockResolvedValue({ current: 'main', active: true, loaded: ['main'], busy: ['build'], sessions: [
    { name: 'main', is_current: true, is_loaded: true, is_busy: false, modified_at: '', modified_unix: 0, session_type: 'workspace' },
    { name: 'build', is_current: false, is_loaded: true, is_busy: true, modified_at: '', modified_unix: 0, session_type: 'container' },
    { name: 'old', is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: 0 },
    { name: 'main-review', is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: 0, thread_parent: 'main', thread_title: 'Review', thread_created_at: 1 },
    { name: 'main-docs', is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: 0, thread_parent: 'main', thread_title: 'Docs', thread_created_at: 2 },
  ] });
  threads.list.mockResolvedValue({ session_name: 'main', thread_group_id: 'g', current_thread_id: 't1', threads: [
    thread('t1', 'main', 'idle'), thread('t2', 'main-review', 'awaiting_approval', 3), thread('t3', 'main-docs', 'idle'),
  ] });
  sessions.load.mockResolvedValue({});
  folders.list.mockResolvedValue({ groups: [], members: {} });
});

it('maps states to signs and guards thread deletion', () => {
  expect(threadSign('awaiting_approval' as never)).toBe('waiting');
  expect(threadSign('running' as never)).toBe('active');
  expect(threadSign('error' as never)).toBe('failed');
  expect(sessionSign({ is_busy: false, is_loaded: true } as never, true, true)).toBe('waiting');
  expect(sessionSign({ is_busy: true, is_loaded: true } as never, false, false)).toBe('active');
  expect(canDeleteThread(thread('t1', 'main', 'idle') as never, 'main')).toBe(false);
  expect(canDeleteThread(thread('t2', 'x', 'running') as never, 'main')).toBe(false);
  expect(canDeleteThread(thread('t3', 'x', 'idle') as never, 'main')).toBe(true);
});

it('nests threads beneath their session, oldest first; an orphaned thread stands alone', () => {
  const s = (name: string, extra = {}) => ({ name, is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: 0, ...extra });
  const families = nestSessions([
    s('alpha'), s('b', { thread_parent: 'alpha', thread_created_at: 2 }), s('a', { thread_parent: 'alpha', thread_created_at: 1 }),
    s('orphan', { thread_parent: 'gone' }),
  ] as never);
  expect(families.map(f => [f.session.name, f.threads.map(t => t.name)])).toEqual([['alpha', ['a', 'b']], ['orphan', []]]);
});

it('lists threads under their session, and opens an unloaded session by loading it', async () => {
  const onClose = jest.fn();
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={onClose} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByTestId('thread-main-review')).toBeTruthy());
  expect(ui.queryByTestId('session-main-review')).toBeNull();
  expect(ui.getByText('Review')).toBeTruthy();
  expect(ui.getByText('3 new')).toBeTruthy();
  expect(ui.getByText('workspace · 2 threads · needs you')).toBeTruthy();
  expect(ui.getByText('container · working')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByText('old')); });
  expect(sessions.load).toHaveBeenCalledWith('old', undefined, undefined, { timeoutMs: 30_000 });
  expect(useConnectionStore.getState().activeSessionName).toBe('old');
  expect(onClose).toHaveBeenCalled();
});

it('opens a loaded session at once and moves the server\'s focus in the background', async () => {
  const onClose = jest.fn();
  let focused: () => void = () => undefined;
  sessions.focus.mockImplementation(() => new Promise<void>(resolve => { focused = () => resolve(); }));
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={onClose} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByText('build')).toBeTruthy());
  fireEvent.press(ui.getByText('build'));
  // The server has not answered yet; the chat has already moved.
  expect(useConnectionStore.getState().activeSessionName).toBe('build');
  expect(onClose).toHaveBeenCalled();
  expect(sessions.focus).toHaveBeenCalledWith('build', { timeoutMs: 8_000 });
  expect(sessions.load).not.toHaveBeenCalled();
  await act(async () => { focused(); });
  expect(useConnectionStore.getState().activeSessionName).toBe('build');
});

it('loads a session the server unloaded since the list was read, and goes back when that fails too', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  sessions.focus.mockRejectedValue(new Error('404'));
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByText('build')).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByText('build')); });
  expect(sessions.load).toHaveBeenCalledWith('build', undefined, undefined, { timeoutMs: 30_000 });
  expect(useConnectionStore.getState().activeSessionName).toBe('build');
  expect(alert).not.toHaveBeenCalled();

  act(() => { useConnectionStore.setState({ activeSessionName: 'main' } as never); });
  sessions.load.mockRejectedValue(new Error('gone'));
  await act(async () => { fireEvent.press(ui.getByText('build')); });
  expect(alert).toHaveBeenCalled();
  expect(useConnectionStore.getState().activeSessionName).toBe('main');
  alert.mockRestore();
});

it('keeps the drawer on "Opening…" while an unloaded session loads', async () => {
  const onClose = jest.fn();
  let loaded: () => void = () => undefined;
  sessions.load.mockImplementation(() => new Promise<void>(resolve => { loaded = () => resolve(); }));
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={onClose} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByText('old')).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByText('old')); });
  expect(ui.getByText('Opening…')).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
  expect(useConnectionStore.getState().activeSessionName).toBe('main');
  await act(async () => { loaded(); });
  expect(useConnectionStore.getState().activeSessionName).toBe('old');
  expect(onClose).toHaveBeenCalled();
});

it('never stacks list requests behind a slow server', async () => {
  jest.useFakeTimers();
  let answer: () => void = () => undefined;
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await act(async () => { await Promise.resolve(); });
  const listed = sessions.list.mock.calls.length;
  const value = await sessions.list.mock.results[0].value;
  sessions.list.mockImplementation(() => new Promise(resolve => { answer = () => resolve(value); }));
  await act(async () => { jest.advanceTimersByTime(3_000); });
  expect(sessions.list.mock.calls.length).toBe(listed + 1);
  // Two more ticks pass with that request still unanswered.
  await act(async () => { jest.advanceTimersByTime(6_000); });
  expect(sessions.list.mock.calls.length).toBe(listed + 1);
  await act(async () => { answer(); });
  await act(async () => { jest.advanceTimersByTime(3_000); });
  expect(sessions.list.mock.calls.length).toBe(listed + 2);
  ui.unmount();
  jest.useRealTimers();
});

it('offers delete for an idle thread only, behind a confirmation', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByTestId('thread-main-review')).toBeTruthy());
  fireEvent(ui.getByText('Review'), 'longPress');
  expect(ui.getByText('The thread is still running')).toBeTruthy();
  fireEvent.press(ui.getByText('Delete thread'));
  expect(alert).not.toHaveBeenCalled();
  alert.mockRestore();
});

it('deletes an idle thread after confirming', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByTestId('thread-main-docs')).toBeTruthy());
  fireEvent(ui.getByText('Docs'), 'longPress');
  fireEvent.press(ui.getByText('Delete thread'));
  expect(alert).toHaveBeenCalledWith('Delete thread?', expect.stringContaining('Docs'), expect.any(Array));
  const confirm = (alert.mock.calls[0][2] as Array<{ text: string; onPress?: () => Promise<void> }>).find(b => b.text === 'Delete');
  threads.remove.mockResolvedValue({});
  sessions.unload.mockResolvedValue({});
  await act(async () => { await confirm?.onPress?.(); });
  expect(threads.remove).toHaveBeenCalledWith('t3', 'main', { timeoutMs: 12_000 });
  alert.mockRestore();
});

it('marks every session the server says is awaiting input, not only the open one', async () => {
  usePromptStore.setState({ queue: [] as never });
  sessions.list.mockResolvedValueOnce({ current: 'main', active: true, loaded: ['main', 'build'], busy: [], awaiting_input: ['build'], sessions: [
    { name: 'main', is_current: true, is_loaded: true, is_busy: false, awaiting_input: false, modified_at: '', modified_unix: 0, session_type: 'workspace' },
    { name: 'build', is_current: false, is_loaded: true, is_busy: true, awaiting_input: true, modified_at: '', modified_unix: 0, session_type: 'container' },
  ] });
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByText('container · needs you')).toBeTruthy());
  // "Loaded" is the group's heading, not repeated in each row.
  expect(ui.getByText('workspace')).toBeTruthy();
  expect(ui.queryByText('workspace · loaded')).toBeNull();
  expect(sessionSign({ is_busy: true, is_loaded: true, awaiting_input: true } as never, false, false)).toBe('waiting');
});

it('stops refreshing the list while the app is not in front', async () => {
  jest.useFakeTimers();
  const state = Object.getOwnPropertyDescriptor(AppState, 'currentState');
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await act(async () => { await Promise.resolve(); });
  await act(async () => { jest.advanceTimersByTime(3_000); });
  const listed = sessions.list.mock.calls.length;
  expect(listed).toBeGreaterThan(1);
  Object.defineProperty(AppState, 'currentState', { configurable: true, writable: true, value: 'background' });
  await act(async () => { jest.advanceTimersByTime(9_000); });
  expect(sessions.list.mock.calls.length).toBe(listed);
  Object.defineProperty(AppState, 'currentState', { configurable: true, writable: true, value: 'active' });
  await act(async () => { jest.advanceTimersByTime(3_000); });
  expect(sessions.list.mock.calls.length).toBe(listed + 1);
  if (state) Object.defineProperty(AppState, 'currentState', state);
  ui.unmount();
  jest.useRealTimers();
});

// Loaded sessions group above the rest; each group folds away, and so does each session's threads.
it('groups loaded sessions first and folds groups and threads', async () => {
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByTestId('drawer-group-unloaded')).toBeTruthy());
  expect(ui.getByTestId('drawer-group-loaded')).toBeTruthy();
  // The open session's threads start unfolded.
  expect(ui.getByTestId('thread-main-review')).toBeTruthy();
  expect(ui.getByTestId('session-old')).toBeTruthy();

  fireEvent.press(ui.getByTestId('drawer-group-unloaded'));
  expect(ui.queryByTestId('session-old')).toBeNull();
  expect(ui.getByTestId('session-build')).toBeTruthy();
  fireEvent.press(ui.getByTestId('drawer-group-unloaded'));
  expect(ui.getByTestId('session-old')).toBeTruthy();

  fireEvent.press(ui.getByTestId('threads-toggle-main'));
  expect(ui.queryByTestId('thread-main-review')).toBeNull();
  expect(ui.getByTestId('session-main')).toBeTruthy();
  fireEvent.press(ui.getByTestId('drawer-group-loaded'));
  expect(ui.queryByTestId('session-main')).toBeNull();
});

it('puts a family in the loaded group when only a thread is loaded', () => {
  const s = (name: string, extra = {}) => ({ name, is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: 0, ...extra });
  const groups = groupFamilies(nestSessions([
    s('parent'), s('alone'), s('parent-t', { thread_parent: 'parent', is_loaded: true }),
  ] as never));
  expect(groups.map(group => group.label)).toEqual(['Loaded', 'Not loaded']);
  expect(groups[0].families.map(f => f.session.name)).toEqual(['parent']);
  expect(groups[1].families.map(f => f.session.name)).toEqual(['alone']);
  expect(groupFamilies([]).length).toBe(0);
});


it('moves archived sessions to an Archive group, keeping their threads beneath them', () => {
  const s = (name: string, extra = {}) => ({ name, is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: 0, ...extra });
  const groups = groupFamilies(nestSessions([
    s('old', { archived_at: 100 }), s('old-t', { thread_parent: 'old', archived_at: 100 }),
    s('live', { is_loaded: true }), s('live-done', { thread_parent: 'live', archived_at: 200 }), s('live-open', { thread_parent: 'live' }),
  ] as never));
  expect(groups.map(group => group.label)).toEqual(['Loaded', 'Archive']);
  expect(groups[0].families.map(f => [f.session.name, f.threads.map(t => t.name)])).toEqual([['live', ['live-open']]]);
  // Most recently archived first.
  expect(groups[1].families.map(f => [f.session.name, f.threads.map(t => t.name)])).toEqual([['live', ['live-done']], ['old', ['old-t']]]);
  // A thread archived on its own lists under its session's name; the session itself stays active.
  expect(groups[1].families.map(f => !!f.archiveHolder)).toEqual([true, false]);
});

it('shows how long ago each session and thread was active', async () => {
  const now = Date.now() / 1000;
  sessions.list.mockResolvedValue({ current: 'main', active: true, loaded: ['main'], busy: [], sessions: [
    { name: 'main', is_current: true, is_loaded: true, is_busy: false, modified_at: '', modified_unix: now - 3 * 86400 },
    { name: 'stale', is_current: false, is_loaded: false, is_busy: false, modified_at: '', modified_unix: now - 15 * 86400 },
  ] });
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByText('3d ago')).toBeTruthy());
  expect(ui.getByText('2w ago')).toBeTruthy();
  ui.unmount();
});

it('shows sessions while the optional thread roster is still pending', async () => {
  threads.list.mockReturnValueOnce(new Promise(() => {}));
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByText('build')).toBeTruthy());
  expect(threads.list).toHaveBeenCalled();
  ui.unmount();
});


it('lists sessions inside nested groups, folds them, and moves a session from its menu', async () => {
  folders.list.mockResolvedValue({
    groups: [{ id: 'g1', name: 'rsq-cloud', parent: null, order: 0 }, { id: 'g2', name: 'infra', parent: 'g1', order: 0 }],
    members: { build: 'g2' },
  });
  folders.assign.mockResolvedValue({
    groups: [{ id: 'g1', name: 'rsq-cloud', parent: null, order: 0 }, { id: 'g2', name: 'infra', parent: 'g1', order: 0 }],
    members: { build: 'g2', old: 'g1' },
  });
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByTestId('folder-g1')).toBeTruthy());
  expect(ui.getByTestId('folder-g2')).toBeTruthy();
  expect(ui.getByTestId('session-build')).toBeTruthy();

  // Folding the outer group hides the inner group and its session.
  fireEvent.press(ui.getByTestId('folder-g1'));
  expect(ui.queryByTestId('folder-g2')).toBeNull();
  expect(ui.queryByTestId('session-build')).toBeNull();
  fireEvent.press(ui.getByTestId('folder-g1'));

  // Long-press → Move to group… → rsq-cloud.
  fireEvent(ui.getByTestId('session-old'), 'longPress');
  await act(async () => { fireEvent.press(ui.getByTestId('action-sheet-move')); });
  await act(async () => { fireEvent.press(ui.getByTestId('action-sheet-to-g1')); });
  expect(folders.assign).toHaveBeenCalledWith(['old'], 'g1');
});

it('works against a server without groups', async () => {
  folders.list.mockRejectedValue(new Error('404'));
  const ui = render(<ThemeProvider statusBar={false}><SessionsDrawer visible onClose={jest.fn()} /></ThemeProvider>);
  await waitFor(() => expect(ui.getByTestId('session-old')).toBeTruthy());
  expect(ui.queryByTestId('folder-g1')).toBeNull();
});
