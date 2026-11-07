// Workspace panels as Mu pages (mobile_parity.md §6 Chat; modes_v2.md §5.4): the page header
// carries the state sentence and text tabs; entries are rows with status signs; destructive
// actions ask first; answers and file reads go to the server.
import React from 'react';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';

const mockGoBack = jest.fn();
jest.mock('@react-navigation/native', () => {
  const React = require('react');
  return {
    useNavigation: () => ({ canGoBack: () => true, goBack: mockGoBack, navigate: jest.fn() }),
    useFocusEffect: (fn: () => void) => React.useEffect(fn, [fn]),
  };
});
jest.mock('../../src/api/loop', () => ({ loopApi: { getState: jest.fn(), control: jest.fn(async () => ({})) } }));
jest.mock('../../src/api/security', () => ({ securityApi: { getState: jest.fn(), approveFinding: jest.fn(async () => ({})), refuteFinding: jest.fn(async () => ({})) } }));
jest.mock('../../src/api/prompts', () => ({ promptsApi: { listPending: jest.fn(), answer: jest.fn(async () => ({})), cancel: jest.fn(async () => ({})) } }));
jest.mock('../../src/api/files', () => ({ filesApi: { getTree: jest.fn(), readFile: jest.fn(), save: jest.fn(async () => ({ ok: true, mtime: 2 })) } }));
jest.mock('../../src/api/workspace', () => ({
  ...jest.requireActual('../../src/api/workspace'),
  workspaceApi: { status: jest.fn(), diff: jest.fn(), log: jest.fn(), commit: jest.fn(), notes: jest.fn(), saveNotes: jest.fn(async () => ({ ok: true })), board: jest.fn(), churn: jest.fn() },
}));

import { loopApi } from '../../src/api/loop';
import { securityApi } from '../../src/api/security';
import { promptsApi } from '../../src/api/prompts';
import { filesApi } from '../../src/api/files';
import { workspaceApi } from '../../src/api/workspace';
import { useComposerDraft } from '../../src/store/composerDraft';
import { LoopScreen } from '../../src/screens/LoopScreen';
import { SecurityScreen } from '../../src/screens/SecurityScreen';
import { PromptsScreen } from '../../src/screens/PromptsScreen';
import { WorkspaceScreen } from '../../src/screens/WorkspaceScreen';
import { ThemeProvider } from '../../src/theme/ThemeContext';
import { ToastHost } from '../../src/ui';

const wrap = (node: React.ReactElement) => render(<ThemeProvider statusBar={false}><ToastHost>{node}</ToastHost></ThemeProvider>);

const workspace = (mode: string, title: string) => ({
  schema_version: 1, mode, title, objective: 'Keep autonomous work inspectable.',
  status: { label: 'Running', tone: 'active' },
  views: [{ id: 'overview', label: 'Overview' }, { id: 'backlog', label: 'Backlog', count: 2 }],
  metrics: [{ id: 'm1', label: 'queued', value: 2, tone: 'warn', detail: '' }],
  quality: [{ id: 'q1', label: 'Evidence', state: 'not-assessed', detail: 'Completion is self-reported.' }],
  search_placeholder: '', provenance: 'loop_state.json',
});

beforeEach(() => jest.clearAllMocks());

const mission = (over: Record<string, unknown> = {}) => ({
  id: 'm1', goal: 'Ship it', status: 'running', status_reason: '', goal_history: [], budget: { max_cost_usd: 10 }, spent: { cost_usd: 3.4 },
  done_when: [{ id: 'c1', text: 'Tests pass', check: null, met: true, evidence: ['r1'], attested_by: '', note: '' }],
  increments: [{ n: 1, objective: 'Write the parser', result: 'passed', decision: '', next: 'wire the CLI', work_item: '', actions: [], evidence: ['r1'], delegations: [], remediation_item: '', at: 1 }],
  started_at: Date.now() / 1000, ended_at: null, ...over,
});
const loopState = (over: Record<string, unknown> = {}) => ({
  active: true, mission: mission(), budget_meter: { kind: 'cost_usd', used: 3.4, cap: 10, ratio: 0.34 }, current_item: 'w2', blockers: [], past: [],
  backlog: [{ id: 'w1', title: 'Write the parser', status: 'done', note: '' }, { id: 'w2', title: 'Wire the CLI', status: 'blocked', note: '' }],
  runs: [{ id: 'r1', purpose: 'verify', command: 'pytest -q', cwd: '/w', exit_code: 0, passed: true, predicate: { exit: 0 }, predicate_text: 'exit code 0', excerpt: '3 passed', duration_s: 2.1, runner: 'host' }],
  ...over,
});

it('Loop: the mission feeds the state sentence; Pause is real, Stop asks first', async () => {
  (loopApi.getState as jest.Mock).mockResolvedValue(loopState());
  const ui = wrap(<LoopScreen />);
  expect(await ui.findByText('Ship it')).toBeTruthy();
  expect(ui.getByText('Running', { exact: false })).toBeTruthy();
  expect(ui.getByText('increment 1', { exact: false })).toBeTruthy();
  expect(ui.getAllByText('$3.40 of $10.00', { exact: false }).length).toBe(2); // state sentence + budget meter
  expect(ui.getByText('cost $3.40 of $10.00')).toBeTruthy();
  expect(ui.queryByTestId('mode-now')).toBeNull();
  await act(async () => { fireEvent.press(ui.getByTestId('loop-pause')); });
  expect(loopApi.control).toHaveBeenCalledWith('pause');
  fireEvent.press(ui.getByTestId('loop-screen-header-tabs-backlog'));
  expect(ui.getByText('Wire the CLI')).toBeTruthy();
  expect(ui.getByText('blocked')).toBeTruthy();
  fireEvent.press(ui.getByText('Chat'));
  expect(mockGoBack).toHaveBeenCalled();
});

it('Loop: a paused mission waits in Now with Resume; Stop needs confirmation', async () => {
  (loopApi.getState as jest.Mock).mockResolvedValue(loopState({ mission: mission({ status: 'paused', status_reason: 'user paused' }) }));
  const ui = wrap(<LoopScreen />);
  expect(await ui.findByText('Mission paused')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByTestId('now-resume')); });
  expect(loopApi.control).toHaveBeenCalledWith('resume');
  (loopApi.control as jest.Mock).mockClear();
  await act(async () => { fireEvent.press(ui.getByTestId('loop-screen-header-menu')); });
  await act(async () => { fireEvent.press(ui.getByText('Stop mission')); });
  expect(loopApi.control).not.toHaveBeenCalled();
  await act(async () => { fireEvent.press(ui.getByTestId('server-action-ok')); });
  expect(loopApi.control).toHaveBeenCalledWith('stop');
});

it('Loop: says so when there is no mission', async () => {
  (loopApi.getState as jest.Mock).mockResolvedValue({ active: false, mission: null, budget_meter: null, backlog: [], current_item: null, blockers: [], runs: [], past: [] });
  const ui = wrap(<LoopScreen />);
  expect(await ui.findByText('No mission')).toBeTruthy();
});

it('Security: refuting a finding asks first and does nothing when cancelled', async () => {
  (securityApi.getState as jest.Mock).mockResolvedValue({
    active: true, summary: null, report: { summary: 'Two issues.' }, workspace: workspace('security', 'Verification bench'),
    findings: [{ finding_id: 'f1', title: 'SQL injection', summary: 'Unescaped id', vulnerability_class: 'injection', severity: 'high', affected_paths: ['app.py'],
      exploit_path: '/q?id=', references: [], status: 'open', has_proof: true, proof_verified: false, proof_command: 'curl', proof_description: '',
      proof_verified_at: null, has_remediation: false, remediation_verified: false, remediation_description: '', remediation_verified_at: null, patch_diff: '' }],
  });
  const ui = wrap(<SecurityScreen />);
  expect(await ui.findByText('SQL injection')).toBeTruthy();
  expect(ui.getByText('PoC pending · fix none')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByTestId('refute-f1')); });
  expect(ui.getByText('Abandon this finding as invalid?')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByText('Cancel')); });
  expect(securityApi.refuteFinding).not.toHaveBeenCalled();
  expect(ui.queryByTestId('approve-f1')).toBeNull();
  expect(securityApi.approveFinding).not.toHaveBeenCalled();
});

it('Prompts: answering sends the text', async () => {
  (promptsApi.listPending as jest.Mock).mockResolvedValue({ pending: [{ id: 'p1', question: 'Which branch?' }] });
  const ui = wrap(<PromptsScreen />);
  expect(await ui.findByText('Which branch?')).toBeTruthy();
  expect(ui.getByText('1 need you', { exact: false })).toBeTruthy();
  fireEvent.press(ui.getByTestId('pending-p1-answer'));
  fireEvent.changeText(ui.getByTestId('answer-text'), ' main ');
  await act(async () => { fireEvent.press(ui.getByTestId('answer-send')); });
  expect(promptsApi.answer).toHaveBeenCalledWith('p1', { text: 'main' });
});

const board = (feature: string | null) => ({ feature: feature ? { id: 'f1', title: feature, status: 'executing' } : null, columns: [
  { id: 'todo', title: 'To do', tasks: [{ id: 1, title: 'Write parser', status: 'not_started', objective: '', origin: 'plan', criteria_total: 2, criteria_met: 0 }] },
  { id: 'doing', title: 'In progress', tasks: [] }, { id: 'blocked', title: 'Blocked', tasks: [] }, { id: 'done', title: 'Done', tasks: [] },
] });
const commit = { sha: 'abc1234def', short: 'abc1234', author: 'Bryan', date: '2026-11-07T10:00:00+10:00', subject: 'Add zen mode' };

beforeEach(() => {
  (workspaceApi.status as jest.Mock).mockResolvedValue({ root: '/w', branch: 'main', truncated: false,
    files: [{ path: 'app.py', code: ' M', status: 'modified' }],
    diff: 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+new\n' });
  (workspaceApi.log as jest.Mock).mockResolvedValue({ root: '/w', commits: [commit] });
  (workspaceApi.commit as jest.Mock).mockResolvedValue({ ...commit, body: '', files: ['app.py'], stat: ' app.py | 2 +-', diff: '', truncated: false });
  (workspaceApi.notes as jest.Mock).mockResolvedValue({ content: '' });
  (workspaceApi.board as jest.Mock).mockResolvedValue(board(null));
  useComposerDraft.setState({ draft: null });
});

it('Workspace: Changes lists changed files with status letters on the current branch', async () => {
  const ui = wrap(<WorkspaceScreen />);
  expect(await ui.findByTestId('change-app.py')).toBeTruthy();
  expect(ui.getByLabelText('modified')).toBeTruthy();
  expect(ui.getByText('M')).toBeTruthy();
  expect(ui.getByText('main')).toBeTruthy(); // the state sentence carries the branch
  expect(ui.queryByText('Board')).toBeNull();
});

it('Workspace: a changed file opens its own highlighted diff; an untracked file shows as added and opens in the editor', async () => {
  (workspaceApi.status as jest.Mock).mockResolvedValue({ root: '/w', branch: 'main', truncated: false,
    files: [{ path: 'app.py', code: ' M', status: 'modified' }, { path: 'docs/readme.md', code: ' M', status: 'modified' }, { path: 'new.py', code: '??', status: 'untracked' }],
    diff: 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+def new():\n'
      + 'diff --git a/docs/readme.md b/docs/readme.md\n--- a/docs/readme.md\n+++ b/docs/readme.md\n@@ -1 +1,2 @@\n a\n+b\n' });
  (workspaceApi.diff as jest.Mock).mockImplementation(async (path: string) => path === 'app.py'
    ? { path, status: 'modified', truncated: false, diff: 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+def new():\n' }
    : { path, status: 'untracked', truncated: false, diff: 'diff --git a/new.py b/new.py\nnew file mode 100644\n--- /dev/null\n+++ b/new.py\n@@ -0,0 +1 @@\n+x = 1\n' });
  (filesApi.readFile as jest.Mock).mockResolvedValue({ path: '/w/new.py', content: 'x = 1', size: 5, readonly: false, mtime: 1 });
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByTestId('change-app.py')); });
  expect(workspaceApi.diff).toHaveBeenLastCalledWith('app.py');
  const diff = await ui.findByTestId('change-diff');
  expect(within(diff).getByText('def')).toBeTruthy(); // the keyword is its own highlighted span
  expect(within(diff).queryByText('docs/readme.md')).toBeNull(); // only this file's diff
  expect(ui.getByTestId('change-diff-crumbs').props.children).toBe('w  ›  app.py');
  await act(async () => { fireEvent.press(await ui.findByTestId('change-new.py')); });
  expect(workspaceApi.diff).toHaveBeenLastCalledWith('new.py');
  expect(within(await ui.findByTestId('change-diff')).getByText('x')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByTestId('change-open-file')); });
  expect(filesApi.readFile).toHaveBeenCalledWith('/w/new.py');
  expect(await ui.findByTestId('file-viewer')).toBeTruthy();
});

it('Workspace: a commit opens with its detail and Ask in chat hands a ref to the composer', async () => {
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByText('History')); });
  await act(async () => { fireEvent.press(await ui.findByText('Add zen mode')); });
  expect(workspaceApi.commit).toHaveBeenCalledWith('abc1234def');
  await act(async () => { fireEvent.press(await ui.findByTestId('commit-ask')); });
  expect(useComposerDraft.getState().draft).toBe('What did we do in @commit:abc1234 ? ');
  expect(mockGoBack).toHaveBeenCalled();
});

it('Workspace: the Explorer expands folders in place and opens files in a highlighted editor that saves', async () => {
  (filesApi.getTree as jest.Mock).mockImplementation(async (path?: string) => path
    ? { path, entries: [{ name: 'app.py', path: `${path}/app.py`, is_dir: false, size: 2048 }] }
    : { roots: [{ name: 'w', path: '/w', is_dir: true, size: null, children: [
      { name: 'src', path: '/w/src', is_dir: true, size: null, children: null },
      { name: 'README.md', path: '/w/README.md', is_dir: false, size: 10 },
    ] }] });
  (filesApi.readFile as jest.Mock).mockResolvedValue({ path: '/w/src/app.py', content: 'def hi():\n    print("hi")', size: 11, readonly: false, mtime: 1 });
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByText('Explorer')); });
  // The workspace folder starts open (pre-fetched); folders sort before files.
  expect(await ui.findByTestId('file-src')).toBeTruthy();
  expect(ui.queryByTestId('file-app.py')).toBeNull();
  await act(async () => { fireEvent.press(ui.getByTestId('file-src')); });
  expect(filesApi.getTree).toHaveBeenLastCalledWith('/w/src');
  expect(await ui.findByTestId('file-app.py')).toBeTruthy();
  expect(ui.getByTestId('file-README.md')).toBeTruthy(); // the tree stays; nothing navigated away
  await act(async () => { fireEvent.press(ui.getByTestId('file-app.py')); });
  const code = await ui.findByTestId('file-code');
  expect(within(code).getByTestId('line-1').props.children).toBe(1);
  expect(within(code).getByTestId('line-2').props.children).toBe(2);
  expect(within(code).getByText('def')).toBeTruthy();
  expect(ui.getByTestId('file-crumbs').props.children).toBe('w  ›  src  ›  app.py');
  expect(ui.getByTestId('file-status').props.children).toBe('Python  ·  2 lines');
  await act(async () => { fireEvent.press(ui.getByTestId('file-edit')); });
  const editor = await ui.findByTestId('file-content');
  await act(async () => { fireEvent.changeText(editor, 'print("bye")'); });
  expect(ui.getByTestId('file-status').props.children).toBe('Python  ·  1 line  ·  unsaved');
  await act(async () => { fireEvent.press(ui.getByTestId('file-save')); });
  expect(filesApi.save).toHaveBeenCalledWith('/w/src/app.py', 'print("bye")', 1);
});

it('Workspace: collapsing a folder hides its children without refetching', async () => {
  (filesApi.getTree as jest.Mock).mockResolvedValue({ roots: [{ name: 'w', path: '/w', is_dir: true, size: null, children: [
    { name: 'src', path: '/w/src', is_dir: true, size: null, children: [{ name: 'a.ts', path: '/w/src/a.ts', is_dir: false, size: 1 }] },
  ] }] });
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByText('Explorer')); });
  await act(async () => { fireEvent.press(await ui.findByTestId('file-src')); });
  expect(await ui.findByTestId('file-a.ts')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByTestId('file-src')); });
  expect(ui.queryByTestId('file-a.ts')).toBeNull();
  expect(filesApi.getTree).toHaveBeenCalledTimes(1);
});

it('Workspace: notes save as you type; the board shows in feature mode', async () => {
  jest.useFakeTimers();
  (workspaceApi.board as jest.Mock).mockResolvedValue(board('Zen mode'));
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByText('Notes')); });
  await act(async () => { fireEvent.changeText(await ui.findByTestId('workspace-notes'), '- idea'); });
  await act(async () => { jest.advanceTimersByTime(1000); });
  expect(workspaceApi.saveNotes).toHaveBeenCalledWith('- idea');
  jest.useRealTimers();
  await act(async () => { fireEvent.press(await ui.findByText('Board')); });
  expect(await ui.findByTestId('task-1')).toBeTruthy();
});


const PATCH = 'diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+new\n'
  + 'diff --git a/docs/readme.md b/docs/readme.md\n--- a/docs/readme.md\n+++ b/docs/readme.md\n@@ -1 +1,2 @@\n a\n+b\n';

it('Workspace: History draws the branch graph with refs, and a commit lists files that open their own diff', async () => {
  (workspaceApi.log as jest.Mock).mockResolvedValue({ root: '/w', commits: [
    { sha: 'm1', short: 'm1', author: 'Bryan', date: '2026-11-07T10:00:00+10:00', subject: 'Merge feature', parents: ['d1', 'c1'], refs: [{ name: 'HEAD', kind: 'head' }, { name: 'main', kind: 'branch' }] },
    { sha: 'd1', short: 'd1', author: 'Bryan', date: '2026-11-06T10:00:00+10:00', subject: 'Fix main', parents: ['b1'] },
    { sha: 'c1', short: 'c1', author: 'Bryan', date: '2026-11-05T10:00:00+10:00', subject: 'Add feature', parents: ['b1'], refs: [{ name: 'feature', kind: 'branch' }] },
    { sha: 'b1', short: 'b1', author: 'Bryan', date: '2026-11-04T10:00:00+10:00', subject: 'Base', parents: [], refs: [{ name: 'v1', kind: 'tag' }] },
  ] });
  (workspaceApi.commit as jest.Mock).mockResolvedValue({ sha: 'm1', short: 'm1', author: 'Bryan', date: '2026-11-07T10:00:00+10:00', subject: 'Merge feature', body: '', files: ['app.py', 'docs/readme.md'], stat: '', diff: PATCH, truncated: false });
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByText('History')); });
  for (const ref of ['main', 'feature', 'v1']) expect(await ui.findByTestId(`ref-${ref}`)).toBeTruthy();
  for (const sha of ['m1', 'd1', 'c1', 'b1']) expect(ui.getByTestId(`commit-${sha}`)).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByTestId('commit-m1')); });
  expect(await ui.findByTestId('commit-file-docs/readme.md')).toBeTruthy();
  await act(async () => { fireEvent.press(ui.getByTestId('commit-file-docs/readme.md')); });
  expect(await ui.findByTestId('commit-diff')).toBeTruthy();
});

it('Workspace: Hotspots drills into a folder, opens a file history and jumps to the commit', async () => {
  (workspaceApi.churn as jest.Mock).mockResolvedValue({ root: '/w', days: 90, commits: 9, files: [
    { path: 'src/hot.py', commits: 8, added: 300, deleted: 120, churn: 420, authors: 2, last: '2026-11-07T10:00:00+10:00' },
    { path: 'src/cold.py', commits: 1, added: 10, deleted: 0, churn: 10, authors: 1, last: '2026-10-01T10:00:00+10:00' },
    { path: 'README.md', commits: 2, added: 20, deleted: 5, churn: 25, authors: 1, last: '2026-10-20T10:00:00+10:00' },
  ] });
  const ui = wrap(<WorkspaceScreen />);
  await act(async () => { fireEvent.press(await ui.findByText('Hotspots')); });
  expect(workspaceApi.churn).toHaveBeenLastCalledWith(90);
  expect(await ui.findByTestId('hot-rank-src/hot.py')).toBeTruthy();
  // The treemap sizes itself from its measured width (no layout engine under jest).
  const measure = async () => { await act(async () => { fireEvent(await ui.findByTestId('hot-treemap'), 'layout', { nativeEvent: { layout: { width: 320, height: 320, x: 0, y: 0 } } }); }); };
  await measure();
  await act(async () => { fireEvent.press(await ui.findByTestId('hot-tile-src')); });
  expect(await ui.findByTestId('hot-tile-hot.py')).toBeTruthy();
  expect(ui.queryByTestId('hot-tile-README.md')).toBeNull();
  (workspaceApi.log as jest.Mock).mockResolvedValue({ root: '/w', commits: [commit] });
  await act(async () => { fireEvent.press(ui.getByTestId('hot-tile-hot.py')); });
  expect(workspaceApi.log).toHaveBeenLastCalledWith(0, 50, { path: 'src/hot.py', all: false });
  await act(async () => { fireEvent.press(await ui.findByTestId('hot-commit-abc1234')); });
  expect(workspaceApi.commit).toHaveBeenCalledWith('abc1234def');
  await act(async () => { fireEvent.press(ui.getByTestId('hot-days-30')); });
  expect(workspaceApi.churn).toHaveBeenLastCalledWith(30);
});
