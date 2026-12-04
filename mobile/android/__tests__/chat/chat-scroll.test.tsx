// Following the bottom of the conversation (src/screens/ChatScreen.tsx): while the user's finger
// moves the list, growing output never pulls it back; resting at the bottom resumes following,
// and resting above it leaves the list where the user put it.
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { FlatList } from 'react-native';

let mockStreaming = true;
jest.mock('../../src/hooks/useChatSession', () => ({
  useChatSession: () => ({
    messages: [{ id: 'u1', role: 'user', text: 'Go' }, { id: 'a1', role: 'assistant', text: 'Working on it' }],
    receipts: [], setMessages: jest.fn(), streaming: mockStreaming, waitingForFirstToken: false,
    historyLoading: false, historyCached: true, historyProgress: 1, activityLabel: 'Thinking', sseConnected: true,
    error: null, artifactRevision: 0, hasMore: false, loadingOlder: false, sendMessage: jest.fn(async () => true),
    stop: jest.fn(), retry: jest.fn(), loadOlderHistory: jest.fn(async () => 0), queued: [], cancelQueued: jest.fn(),
  }),
}));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../../src/components/ArtifactStrip', () => ({ ArtifactStrip: () => null }));
jest.mock('../../src/components/EffortControl', () => ({ EffortControl: () => null }));
jest.mock('../../src/components/chat/useContextFill', () => ({ useContextFill: () => 0.3 }));
jest.mock('../../src/api/inspector', () => ({ inspectorApi: { getVariables: jest.fn(async () => ({ groups: [] })), setVariable: jest.fn() } }));
jest.mock('../../src/api/prompts', () => ({ promptsApi: { answer: jest.fn(async () => ({})), cancel: jest.fn(), listPending: jest.fn() } }));
jest.mock('../../src/hooks/useCommandCompletion', () => ({
  useCommandCompletion: () => ({ visible: false, items: [], selectedIdx: 0, update: jest.fn(), close: jest.fn() }),
}));

import { ChatScreen } from '../../src/screens/ChatScreen';
import { useConnectionStore } from '../../src/store/connection';
import { ThemeProvider } from '../../src/theme/ThemeContext';

const VIEW = 800;
const scrollEvent = (contentHeight: number, offset: number, velocity = 0) => ({
  nativeEvent: {
    contentSize: { height: contentHeight, width: 400 },
    layoutMeasurement: { height: VIEW, width: 400 },
    contentOffset: { y: offset, x: 0 },
    velocity: { y: velocity, x: 0 },
  },
});

let scrollToEnd: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  mockStreaming = true;
  scrollToEnd = jest.spyOn(FlatList.prototype, 'scrollToEnd').mockImplementation(() => undefined);
  useConnectionStore.setState({ activeSessionName: 's1', isConnected: true, activeModel: 'm', yolo: false, planMode: false } as never);
});

afterEach(() => {
  scrollToEnd.mockRestore();
  jest.useRealTimers();
});

async function settledChat() {
  const ui = render(
    <ThemeProvider statusBar={false}>
      <ChatScreen mode={{ name: 'default', label: 'Default' }} onOpenModes={jest.fn()} onOpenSettings={jest.fn()} onOpenContext={jest.fn()} artifactsVisible />
    </ThemeProvider>,
  );
  const list = ui.getByTestId('chat-transcript');
  fireEvent(list, 'contentSizeChange', 400, 2000);
  await act(async () => { jest.advanceTimersByTime(3000); });
  scrollToEnd.mockClear();
  return list;
}

async function grow(list: ReturnType<typeof Object>, height: number) {
  fireEvent(list, 'contentSizeChange', 400, height);
  await act(async () => { jest.advanceTimersByTime(100); });
}

it('follows growing output while the list rests at the bottom', async () => {
  const list = await settledChat();
  await grow(list, 2200);
  expect(scrollToEnd).toHaveBeenCalled();
});

it('never pulls the list back while a finger drags near the bottom', async () => {
  const list = await settledChat();
  fireEvent(list, 'scrollBeginDrag', scrollEvent(2000, 1200));
  // The drag passes within the "at the end" band while output keeps arriving.
  fireEvent.scroll(list, scrollEvent(2000, 1190));
  await grow(list, 2100);
  fireEvent.scroll(list, scrollEvent(2100, 1250));
  await grow(list, 2200);
  expect(scrollToEnd).not.toHaveBeenCalled();
});

it('stays where the user left it above the bottom, and resumes once they return to it', async () => {
  const list = await settledChat();
  fireEvent(list, 'scrollBeginDrag', scrollEvent(2000, 1200));
  fireEvent.scroll(list, scrollEvent(2000, 900));
  fireEvent(list, 'scrollEndDrag', scrollEvent(2000, 900, 0));
  await grow(list, 2300);
  expect(scrollToEnd).not.toHaveBeenCalled();

  // Back to the very end with a fling: following resumes when the momentum stops there.
  fireEvent(list, 'scrollBeginDrag', scrollEvent(2300, 900));
  fireEvent(list, 'scrollEndDrag', scrollEvent(2300, 1300, 2));
  fireEvent(list, 'momentumScrollBegin', scrollEvent(2300, 1300));
  await grow(list, 2400);
  expect(scrollToEnd).not.toHaveBeenCalled();
  fireEvent(list, 'momentumScrollEnd', scrollEvent(2400, 1600));
  await grow(list, 2500);
  expect(scrollToEnd).toHaveBeenCalled();
});

// Older messages are prepended while the reader is up the list. The list must hold the rows in
// view whenever it is away from the end (not only while a load is flagged, which had already
// cleared by the render that delivered the rows), and never at the end, where it would fight
// following new output.
it('anchors visible rows whenever the reader is away from the end', async () => {
  mockStreaming = false;
  const list = await settledChat();
  expect(list.props.maintainVisibleContentPosition).toBeUndefined();
  fireEvent(list, 'scrollBeginDrag', scrollEvent(2000, 200));
  fireEvent(list, 'scroll', scrollEvent(2000, 200));
  fireEvent(list, 'scrollEndDrag', scrollEvent(2000, 200, 0));
  // (VirtualizedList offsets the index by the header row, so only presence is meaningful.)
  expect(list.props.maintainVisibleContentPosition).toBeDefined();
  // Back at the end: no anchor, so following new output isn't fought.
  fireEvent(list, 'scrollBeginDrag', scrollEvent(2000, 1200));
  fireEvent(list, 'scroll', scrollEvent(2000, 1200));
  fireEvent(list, 'scrollEndDrag', scrollEvent(2000, 1200, 0));
  expect(list.props.maintainVisibleContentPosition).toBeUndefined();
  mockStreaming = true;
});

it('does not move the list when content shrinks', async () => {
  const list = await settledChat();
  await grow(list, 1800);
  expect(scrollToEnd).not.toHaveBeenCalled();
});
