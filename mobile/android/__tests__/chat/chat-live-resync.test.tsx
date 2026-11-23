// A phone that missed live events catches up without restarting the app (src/hooks/useChatSession.ts):
// a partial replay, a server "resync", or a reconnect that could not resume reloads the running
// turn from history at once instead of when the turn ends. Answer text that is still streaming
// isn't saved yet, so that reload waits for the answer to end.
import { act, renderHook, waitFor } from '@testing-library/react-native';

type Handlers = { onOpen?: (info?: { resumed: boolean }) => void; onMessage?: (event: Record<string, unknown>) => void };
const mockStreams: Array<{ handlers: Handlers }> = [];

jest.mock('../../src/api/sessions', () => ({
  ...jest.requireActual('../../src/api/sessions'),
  sessionsApi: { getHistory: jest.fn(), getActive: jest.fn() },
}));
jest.mock('../../src/api/chat', () => ({
  chatApi: { listInterim: jest.fn(async () => ({ items: [] })), send: jest.fn(), interrupt: jest.fn(), cancelInterim: jest.fn() },
}));
jest.mock('../../src/api/sse', () => ({
  subscribeToEvents: (handlers: Handlers) => {
    const stream = { handlers };
    mockStreams.push(stream);
    return { close: () => { const at = mockStreams.indexOf(stream); if (at >= 0) mockStreams.splice(at, 1); } };
  },
}));

import { sessionsApi } from '../../src/api/sessions';
import { forgetTranscripts, useChatSession } from '../../src/hooks/useChatSession';
import { useConnectionStore } from '../../src/store/connection';

const api = sessionsApi as unknown as Record<string, jest.Mock>;
const turns = [
  { index: 0, role: 'user', parts: [{ type: 'text', text: 'Profile the pool' }] },
  { index: 1, role: 'assistant', parts: [{ type: 'tool_call', tool_name: 'bash', tool_args: { command: 'run step 1' } }] },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockStreams.length = 0;
  forgetTranscripts();
  useConnectionStore.setState({ baseUrl: 'http://192.168.1.20:30311', activeSessionName: 'alpha', isConnected: true } as never);
  api.getActive.mockResolvedValue({ active: true, is_busy: true });
  api.getHistory.mockImplementation(async (name: string) => ({ name, turns, start_index: 0, has_more: false }));
});

async function openRunningTurn() {
  const hook = renderHook(() => useChatSession('alpha'));
  await waitFor(() => expect(api.getHistory).toHaveBeenCalledTimes(1));
  const stream = mockStreams[mockStreams.length - 1];
  await act(async () => {
    stream.handlers.onOpen?.({ resumed: false });
    stream.handlers.onMessage?.({ kind: 'hello', busy: ['alpha'] });
  });
  await waitFor(() => expect(hook.result.current.streaming).toBe(true));
  const before = api.getHistory.mock.calls.length;
  return { hook, stream, before };
}

it('a partial replay reloads the running turn at once', async () => {
  const { hook, stream, before } = await openRunningTurn();
  await act(async () => { stream.handlers.onMessage?.({ kind: 'hello', busy: ['alpha'], resume: 'partial' }); });
  await waitFor(() => expect(api.getHistory.mock.calls.length).toBe(before + 1));
  expect(hook.result.current.streaming).toBe(true);
  hook.unmount();
});

it('a complete replay needs no reload', async () => {
  const { hook, stream, before } = await openRunningTurn();
  await act(async () => { stream.handlers.onMessage?.({ kind: 'hello', busy: ['alpha'], resume: 'complete' }); });
  await act(async () => { await Promise.resolve(); });
  expect(api.getHistory.mock.calls.length).toBe(before);
  hook.unmount();
});

it('a server resync reloads the running turn', async () => {
  const { hook, stream, before } = await openRunningTurn();
  await act(async () => { stream.handlers.onMessage?.({ kind: 'resync' }); });
  await waitFor(() => expect(api.getHistory.mock.calls.length).toBe(before + 1));
  hook.unmount();
});

it('a reconnect that could not resume reloads; one that resumed does not', async () => {
  const { hook, stream, before } = await openRunningTurn();
  await act(async () => { stream.handlers.onOpen?.({ resumed: true }); });
  await act(async () => { await Promise.resolve(); });
  expect(api.getHistory.mock.calls.length).toBe(before);
  await act(async () => { stream.handlers.onOpen?.({ resumed: false }); });
  await waitFor(() => expect(api.getHistory.mock.calls.length).toBe(before + 1));
  hook.unmount();
});

it('while answer text is streaming, the reload waits for the answer to end', async () => {
  const { hook, stream, before } = await openRunningTurn();
  await act(async () => {
    stream.handlers.onMessage?.({ kind: 'assistant_start', turn_id: 'a1', session_name: 'alpha' });
    stream.handlers.onMessage?.({ kind: 'assistant_delta', turn_id: 'a1', text: 'Step 2 is slower because', session_name: 'alpha' });
  });
  await waitFor(() => expect(hook.result.current.messages.some(m => m.role === 'assistant' && m.streaming && m.text.length > 0)).toBe(true));
  await act(async () => { stream.handlers.onMessage?.({ kind: 'resync' }); });
  await act(async () => { await Promise.resolve(); });
  expect(api.getHistory.mock.calls.length).toBe(before);
  await act(async () => { stream.handlers.onMessage?.({ kind: 'assistant_end', turn_id: 'a1', session_name: 'alpha' }); });
  await waitFor(() => expect(api.getHistory.mock.calls.length).toBe(before + 1));
  hook.unmount();
});
