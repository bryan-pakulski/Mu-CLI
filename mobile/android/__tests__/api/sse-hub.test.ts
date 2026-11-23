// One shared SSE connection per (path, session) (documentation/plans/mobile_parity.md §7): the
// stream is filtered with the server's `?session=` parameter, signed with the device token,
// resumes with Last-Event-ID, is shared by subscribers and closed by the last one, and a 401
// puts the phone into the pairing state.
type Listener = (event: Record<string, unknown>) => void;

const mockSources: MockSource[] = [];
class MockSource {
  url: string;
  options: { headers: Record<string, string> };
  listeners: Record<string, Listener[]> = {};
  closed = false;
  constructor(url: string, options: { headers: Record<string, string> }) {
    this.url = url;
    this.options = options;
    mockSources.push(this);
  }
  addEventListener(type: string, fn: Listener) { (this.listeners[type] ||= []).push(fn); }
  removeAllEventListeners() { this.listeners = {}; }
  close() { this.closed = true; }
  emit(type: string, event: Record<string, unknown> = {}) { (this.listeners[type] || []).forEach(fn => fn(event)); }
}
jest.mock('react-native-sse', () => ({ __esModule: true, default: function Source(url: string, options: { headers: Record<string, string> }) { return new MockSource(url, options); } }));

import { saveToken, resetAuthCache } from '../../src/api/auth';
import { MAX_STREAM_CHARS, liveStreamCount, reconnectAllStreams, streamUrl, subscribeToEvents, subscribeToKind } from '../../src/api/sse';
import { useConnectionStore } from '../../src/store/connection';

const BASE = 'http://192.168.1.20:30311';

beforeEach(async () => {
  jest.useFakeTimers();
  mockSources.length = 0;
  resetAuthCache();
  await saveToken(BASE, 'tok-1');
  useConnectionStore.setState({ baseUrl: BASE, activeSessionName: 'main', pairingRequired: false });
});
afterEach(() => { jest.useRealTimers(); });

it('filters by session with the server\'s ?session= parameter', () => {
  expect(streamUrl(BASE, '/api/events', 'my chat')).toBe(`${BASE}/api/events?session=my%20chat`);
  expect(streamUrl(BASE, '/api/jobs/events', null)).toBe(`${BASE}/api/jobs/events`);
  const sub = subscribeToEvents({});
  expect(mockSources[0].url).toBe(`${BASE}/api/events?session=main`);
  sub.close();
});

it('signs the stream with the device token', () => {
  const sub = subscribeToEvents({}, { path: '/api/jobs/events', sessionName: null });
  expect(mockSources[0].options.headers.Authorization).toBe('Bearer tok-1');
  sub.close();
});

it('shares one connection per stream and closes it with the last subscriber', () => {
  const a = jest.fn();
  const b = jest.fn();
  const subA = subscribeToKind('job_changed', a, { path: '/api/jobs/events', sessionName: null });
  const subB = subscribeToKind('job_changed', b, { path: '/api/jobs/events', sessionName: null });
  const other = subscribeToEvents({}, { path: '/api/orchestration/events', sessionName: null });
  expect(mockSources).toHaveLength(2);
  expect(liveStreamCount()).toBe(2);
  mockSources[0].emit('message', { data: JSON.stringify({ kind: 'job_changed', id: 'j1' }), lastEventId: '7' });
  expect(a).toHaveBeenCalledWith(expect.objectContaining({ id: 'j1' }));
  expect(b).toHaveBeenCalledTimes(1);
  subA.close();
  expect(mockSources[0].closed).toBe(false);
  subB.close();
  expect(mockSources[0].closed).toBe(true);
  other.close();
  expect(liveStreamCount()).toBe(0);
});

it('resumes from the last event id after an error, with backoff', () => {
  const onError = jest.fn();
  const sub = subscribeToEvents({ onError }, { sessionName: null });
  mockSources[0].emit('open');
  mockSources[0].emit('message', { data: JSON.stringify({ kind: 'turn_done' }), lastEventId: '42' });
  mockSources[0].emit('error', { message: 'dropped' });
  expect(onError).toHaveBeenCalled();
  expect(mockSources).toHaveLength(1);
  jest.advanceTimersByTime(3_000);
  expect(mockSources).toHaveLength(2);
  expect(mockSources[1].options.headers['Last-Event-ID']).toBe('42');
  sub.close();
});

it('a 401 puts the phone into the pairing state', () => {
  const sub = subscribeToEvents({}, { sessionName: null });
  mockSources[0].emit('error', { xhrStatus: 401, message: 'Unauthorized' });
  expect(useConnectionStore.getState().pairingRequired).toBe(true);
  sub.close();
});

it('reconnects every stream at once after pairing', () => {
  const sub = subscribeToEvents({}, { sessionName: null });
  reconnectAllStreams();
  expect(mockSources).toHaveLength(2);
  expect(mockSources[0].closed).toBe(true);
  sub.close();
});

it('reports malformed payloads instead of dropping them silently', () => {
  const onError = jest.fn();
  const onMessage = jest.fn();
  const sub = subscribeToEvents({ onError, onMessage }, { sessionName: null });
  mockSources[0].emit('message', { data: '{not json' });
  mockSources[0].emit('message', { data: JSON.stringify({ nokind: true }) });
  expect(onError).toHaveBeenCalledTimes(2);
  expect(onMessage).not.toHaveBeenCalled();
  sub.close();
});

it('connects without the library\'s half-second wait', () => {
  const sub = subscribeToEvents({});
  expect((mockSources[0].options as unknown as { timeoutBeforeConnection?: number }).timeoutBeforeConnection).toBe(0);
  sub.close();
});

it('does not parse payloads no subscriber reads when all of them name their kinds', () => {
  const seen = jest.fn();
  const onError = jest.fn();
  const sub = subscribeToEvents({ onMessage: seen, onError }, { path: '/api/events', sessionName: null, kinds: ['orchestration_attention'] });
  // Another session's token, and a payload that would not even parse: both pass by unread.
  mockSources[0].emit('message', { data: JSON.stringify({ kind: 'assistant_delta', text: 'hi' }), lastEventId: '4' });
  mockSources[0].emit('message', { data: '{"kind": "assistant_delta", broken' });
  expect(seen).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  mockSources[0].emit('message', { data: '{"kind": "orchestration_attention", "detail": "orchestration_approval"}', lastEventId: '5' });
  expect(seen).toHaveBeenCalledWith(expect.objectContaining({ kind: 'orchestration_attention', detail: 'orchestration_approval' }));

  // A subscriber that reads everything on the same stream gets everything again.
  const all = jest.fn();
  const other = subscribeToEvents({ onMessage: all }, { path: '/api/events', sessionName: null });
  mockSources[0].emit('message', { data: JSON.stringify({ kind: 'assistant_delta', text: 'hi' }) });
  expect(all).toHaveBeenCalledWith(expect.objectContaining({ kind: 'assistant_delta' }));
  other.close();
  sub.close();
});

it('still resumes from the last event it skipped', () => {
  const sub = subscribeToEvents({}, { path: '/api/events', sessionName: null, kinds: ['orchestration_attention'] });
  mockSources[0].emit('message', { data: JSON.stringify({ kind: 'assistant_delta' }), lastEventId: '9' });
  mockSources[0].emit('error', { message: 'dropped' });
  jest.advanceTimersByTime(20_000);
  expect(mockSources[mockSources.length - 1].options.headers['Last-Event-ID']).toBe('9');
  sub.close();
});


it('tells subscribers whether a connection resumed from an earlier event', () => {
  const onOpen = jest.fn();
  const sub = subscribeToEvents({ onOpen }, { sessionName: null });
  mockSources[0].emit('open');
  expect(onOpen).toHaveBeenLastCalledWith({ resumed: false });
  mockSources[0].emit('message', { data: JSON.stringify({ kind: 'tool_call' }), lastEventId: '5' });
  mockSources[0].emit('error', { message: 'dropped' });
  jest.advanceTimersByTime(3_000);
  mockSources[1].emit('open');
  expect(onOpen).toHaveBeenLastCalledWith({ resumed: true });
  sub.close();
});

it('reopens a long stream before it grows without bound, resuming from its last event', () => {
  const onMessage = jest.fn();
  const sub = subscribeToEvents({ onMessage }, { sessionName: null });
  mockSources[0].emit('open');
  const big = JSON.stringify({ kind: 'assistant_delta', text: 'x'.repeat(MAX_STREAM_CHARS / 2) });
  mockSources[0].emit('message', { data: big, lastEventId: '10' });
  expect(mockSources).toHaveLength(1);
  mockSources[0].emit('message', { data: big, lastEventId: '11' });
  // Both events were delivered, and the connection was replaced at once.
  expect(onMessage).toHaveBeenCalledTimes(2);
  expect(mockSources).toHaveLength(2);
  expect(mockSources[0].closed).toBe(true);
  expect(mockSources[1].options.headers['Last-Event-ID']).toBe('11');
  sub.close();
});
