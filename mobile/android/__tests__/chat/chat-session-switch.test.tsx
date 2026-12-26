// Moving between sessions (src/hooks/useChatSession.ts): a session opened before shows its last
// transcript at once and is reconciled in the background, a session's messages never appear under
// another one, an unchanged history keeps the list it already has, and the stream's greeting right
// after a load does not fetch the history a second time.
import { AppState } from 'react-native';
import { act, renderHook, waitFor } from '@testing-library/react-native';

type Handlers = { onOpen?: () => void; onMessage?: (event: Record<string, unknown>) => void };
const mockStreams: Array<{ session: string | null; handlers: Handlers }> = [];

jest.mock('../../src/api/sessions', () => ({
  ...jest.requireActual('../../src/api/sessions'),
  sessionsApi: { getHistory: jest.fn(), getActive: jest.fn() },
}));
jest.mock('../../src/api/chat', () => ({
  chatApi: { listInterim: jest.fn(async () => ({ items: [] })), send: jest.fn(), interrupt: jest.fn(), cancelInterim: jest.fn() },
}));
jest.mock('../../src/api/sse', () => ({
  subscribeToEvents: (handlers: Handlers, options: { sessionName?: string | null }) => {
    const stream = { session: options.sessionName ?? null, handlers };
    mockStreams.push(stream);
    return { close: () => { const at = mockStreams.indexOf(stream); if (at >= 0) mockStreams.splice(at, 1); } };
  },
}));

import { sessionsApi } from '../../src/api/sessions';
import { forgetTranscripts, useChatSession } from '../../src/hooks/useChatSession';
import { useConnectionStore } from '../../src/store/connection';

const api = sessionsApi as unknown as Record<string, jest.Mock>;
const text = (index: number, role: string, value: string) => ({ index, role, parts: [{ type: 'text', text: value }] });
const toolTurn = (index: number) => ({ index, role: 'assistant', parts: [{ type: 'tool_call', tool_name: 'read_file', tool_args: { path: 'a.py' } }] });
const history: Record<string, unknown[]> = {
  // Two tool calls fold into one activity row, so the list is shorter than the history.
  alpha: [text(0, 'user', 'alpha question'), toolTurn(1), toolTurn(2), text(3, 'assistant', 'alpha answer')],
  beta: [text(0, 'user', 'beta question'), text(1, 'assistant', 'beta answer')],
};
let pending: Array<() => void> = [];
let hold = false;

const texts = (messages: Array<{ text: string; childTurns?: Array<{ text: string }> }>) =>
  messages.flatMap(m => [m.text, ...(m.childTurns || []).map(c => c.text)]).filter(Boolean);

beforeEach(() => {
  jest.clearAllMocks();
  mockStreams.length = 0;
  pending = [];
  hold = false;
  forgetTranscripts();
  useConnectionStore.setState({ baseUrl: 'http://192.168.1.20:30311', activeSessionName: 'alpha', isConnected: true } as never);
  api.getActive.mockResolvedValue({ active: true, is_busy: false });
  api.getHistory.mockImplementation((name: string) => {
    const response = { name, turns: history[name] || [], start_index: 0, has_more: false };
    if (!hold) return Promise.resolve(response);
    return new Promise(resolve => { pending.push(() => resolve(response)); });
  });
});

const open = async () => {
  const hook = renderHook(({ name }: { name: string | null }) => useChatSession(name), { initialProps: { name: 'alpha' as string | null } });
  await waitFor(() => expect(texts(hook.result.current.messages)).toContain('alpha answer'));
  return hook;
};

it('shows a session opened before at once, and never another session\'s messages', async () => {
  const hook = await open();
  expect(hook.result.current.historyCached).toBe(false);

  hook.rerender({ name: 'beta' });
  // First visit: nothing to show until its history arrives.
  expect(texts(hook.result.current.messages)).toEqual([]);
  expect(hook.result.current.historyLoading).toBe(true);
  await waitFor(() => expect(texts(hook.result.current.messages)).toEqual(['beta question', 'beta answer']));

  // Back to alpha while the server is slow: its transcript is already there.
  hold = true;
  hook.rerender({ name: 'alpha' });
  expect(texts(hook.result.current.messages)).toEqual(['alpha question', 'alpha answer']);
  expect(hook.result.current.historyCached).toBe(true);
  expect(hook.result.current.historyLoading).toBe(false);
  // It is still reconciled against the server.
  expect(api.getHistory).toHaveBeenLastCalledWith('alpha', expect.anything());

  // And beta again, also from memory, with alpha's reconcile still unanswered.
  hook.rerender({ name: 'beta' });
  expect(texts(hook.result.current.messages)).toEqual(['beta question', 'beta answer']);
  await act(async () => { pending.forEach(resolve => resolve()); });
  expect(texts(hook.result.current.messages)).toEqual(['beta question', 'beta answer']);
  hook.unmount();
});

it('takes the server\'s version when a cached session changed meanwhile', async () => {
  const hook = await open();
  hook.rerender({ name: 'beta' });
  await waitFor(() => expect(texts(hook.result.current.messages)).toContain('beta answer'));
  history.alpha = [...history.alpha, text(4, 'user', 'alpha follow-up')];
  hook.rerender({ name: 'alpha' });
  expect(texts(hook.result.current.messages)).not.toContain('alpha follow-up');
  await waitFor(() => expect(texts(hook.result.current.messages)).toContain('alpha follow-up'));
  history.alpha = history.alpha.slice(0, 4);
  hook.unmount();
});

it('opens the latest page of a long exchange without waiting for older checkpoints', async () => {
  api.getHistory.mockImplementation((_name: string, options: { beforeIndex?: number }) => {
    if (options.beforeIndex !== undefined) return new Promise(() => {});
    return Promise.resolve({
      name: 'alpha',
      start_index: 3424,
      has_more: true,
      turns: [
        ...Array.from({ length: 79 }, (_, index) => toolTurn(3424 + index)),
        text(3503, 'assistant', 'latest reply'),
      ],
    });
  });

  const hook = renderHook(() => useChatSession('alpha'));
  await waitFor(() => expect(hook.result.current.historyLoading).toBe(false));

  expect(texts(hook.result.current.messages)).toContain('latest reply');
  expect(hook.result.current.hasMore).toBe(true);
  expect(api.getHistory).toHaveBeenCalledTimes(1);
  hook.unmount();
});

it('forgets a deleted session\'s transcript', async () => {
  const hook = await open();
  hook.rerender({ name: 'beta' });
  await waitFor(() => expect(texts(hook.result.current.messages)).toContain('beta answer'));
  forgetTranscripts('alpha');
  hold = true;
  hook.rerender({ name: 'alpha' });
  expect(texts(hook.result.current.messages)).toEqual([]);
  expect(hook.result.current.historyCached).toBe(false);
  hook.unmount();
});

it('keeps the same list when a refresh brings an unchanged history with tool calls', async () => {
  const hook = await open();
  const before = hook.result.current.messages;
  expect(before.some(m => m.role === 'collapse')).toBe(true);
  expect(before.length).toBeLessThan(history.alpha.length);
  const calls = api.getHistory.mock.calls.length;
  await act(async () => { mockStreams[0].handlers.onMessage?.({ kind: 'history_refresh' }); });
  await waitFor(() => expect(api.getHistory.mock.calls.length).toBeGreaterThan(calls));
  await act(async () => { await Promise.resolve(); });
  expect(hook.result.current.messages).toBe(before);
  hook.unmount();
});

it('does not fetch the history again for the stream\'s greeting right after a load', async () => {
  const hook = await open();
  const calls = api.getHistory.mock.calls.length;
  await act(async () => { mockStreams[0].handlers.onMessage?.({ kind: 'hello', busy: [] }); });
  expect(api.getHistory.mock.calls.length).toBe(calls);

  // A greeting long after (the phone was away and reconnected) does reconcile.
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 60_000);
  await act(async () => { mockStreams[0].handlers.onMessage?.({ kind: 'hello', busy: [] }); });
  await waitFor(() => expect(api.getHistory.mock.calls.length).toBeGreaterThan(calls));
  clock.mockRestore();
  hook.unmount();
});

it('stops asking the server for the session\'s state while the app is not in front', async () => {
  jest.useFakeTimers();
  const state = Object.getOwnPropertyDescriptor(AppState, 'currentState');
  const hook = renderHook(() => useChatSession('alpha'));
  await act(async () => { await Promise.resolve(); });
  const opened = api.getActive.mock.calls.length;
  await act(async () => { jest.advanceTimersByTime(5_000); });
  const asked = api.getActive.mock.calls.length;
  expect(asked).toBe(opened + 1);
  Object.defineProperty(AppState, 'currentState', { configurable: true, writable: true, value: 'background' });
  await act(async () => { jest.advanceTimersByTime(15_000); });
  expect(api.getActive.mock.calls.length).toBe(asked);
  Object.defineProperty(AppState, 'currentState', { configurable: true, writable: true, value: 'active' });
  await act(async () => { jest.advanceTimersByTime(5_000); });
  expect(api.getActive.mock.calls.length).toBe(asked + 1);
  if (state) Object.defineProperty(AppState, 'currentState', state);
  hook.unmount();
  jest.useRealTimers();
});


it('lets a slow state response finish across a poll interval', async () => {
  jest.useFakeTimers();
  api.getActive.mockReturnValueOnce(new Promise(() => {}));
  const hook = renderHook(() => useChatSession('alpha'));
  try {
    await act(async () => { jest.advanceTimersByTime(5_000); });
    expect(api.getActive).toHaveBeenCalledTimes(1);
    expect(api.getActive.mock.calls[0][1].signal.aborted).toBe(false);
  } finally {
    hook.unmount();
    jest.useRealTimers();
  }
});
