// Jumping to a prompt from the rail (src/screens/ChatScreen.tsx): when the target row isn't laid
// out yet, the list moves at most twice (one estimate, one exact jump), and a new tap cancels a
// jump still in progress. The old retry loop moved it up to a dozen times per tap.
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { FlatList } from 'react-native';

const mockMessages = Array.from({ length: 12 }, (_, i) => (
  i % 2 === 0 ? { id: `u${i}`, role: 'user', text: `Prompt ${i / 2 + 1}` } : { id: `a${i}`, role: 'assistant', text: `Answer ${i}` }
));
jest.mock('../../src/hooks/useChatSession', () => ({
  useChatSession: () => ({
    messages: mockMessages, receipts: [], setMessages: jest.fn(), streaming: false, waitingForFirstToken: false,
    historyLoading: false, historyCached: true, historyProgress: 1, activityLabel: '', sseConnected: true,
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

let toIndex: jest.SpyInstance;
let toOffset: jest.SpyInstance;
let toEnd: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  toIndex = jest.spyOn(FlatList.prototype, 'scrollToIndex').mockImplementation(() => undefined);
  toOffset = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined);
  toEnd = jest.spyOn(FlatList.prototype, 'scrollToEnd').mockImplementation(() => undefined);
  useConnectionStore.setState({ activeSessionName: 's1', isConnected: true, activeModel: 'm', yolo: false, planMode: false } as never);
});

afterEach(() => {
  toIndex.mockRestore(); toOffset.mockRestore(); toEnd.mockRestore();
  jest.useRealTimers();
});

async function settledChat() {
  const ui = render(
    <ThemeProvider statusBar={false}>
      <ChatScreen mode={{ name: 'default', label: 'Default' }} onOpenModes={jest.fn()} onOpenSettings={jest.fn()} onOpenContext={jest.fn()} artifactsVisible />
    </ThemeProvider>,
  );
  const list = ui.getByTestId('chat-transcript');
  fireEvent(list, 'contentSizeChange', 400, 4000);
  await act(async () => { jest.advanceTimersByTime(3000); });
  toIndex.mockClear(); toOffset.mockClear();
  return { ui, list };
}

const failed = (index: number) => ({ index, highestMeasuredFrameIndex: 0, averageItemLength: 200 });
const moves = () => toIndex.mock.calls.length + toOffset.mock.calls.length;

it('moves the list at most twice when the target row is not laid out yet', async () => {
  const { ui, list } = await settledChat();
  fireEvent.press(ui.getByLabelText(/Jump to prompt 1:/));
  expect(toIndex).toHaveBeenCalledTimes(1);
  // The first exact jump fails: one estimated scroll, then one exact jump once rows are measured.
  fireEvent(list, 'scrollToIndexFailed', failed(0));
  await act(async () => { jest.advanceTimersByTime(300); });
  // The exact jump fails again: the list stays put, no further retries.
  fireEvent(list, 'scrollToIndexFailed', failed(0));
  await act(async () => { jest.advanceTimersByTime(2000); });
  expect(toOffset).toHaveBeenCalledTimes(1);
  expect(toIndex).toHaveBeenCalledTimes(2);
  expect(moves()).toBe(3);
});

it('a new tap cancels a jump still in progress', async () => {
  const { ui, list } = await settledChat();
  fireEvent.press(ui.getByLabelText(/Jump to prompt 1:/));
  fireEvent(list, 'scrollToIndexFailed', failed(0));
  fireEvent.press(ui.getByLabelText(/Jump to prompt 3:/));
  await act(async () => { jest.advanceTimersByTime(2000); });
  // The pending exact jump to prompt 1 never fires; only prompt 3's jump follows.
  expect(toIndex.mock.calls.map(call => call[0].index)).toEqual([0, 4]);
});
