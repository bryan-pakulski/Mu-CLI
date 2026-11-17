// Streaming replaces one message many times a second (src/screens/ChatScreen.tsx): only that
// message's row is drawn again; the rows whose messages did not change are left alone.
import React from 'react';
import { act, render } from '@testing-library/react-native';

let mockMessages: unknown[] = [];
const mockSetMessages = jest.fn();
const mockDrawn: Record<string, number> = {};
jest.mock('../../src/hooks/useChatSession', () => ({
  useChatSession: () => ({
    messages: mockMessages, receipts: [], setMessages: mockSetMessages, streaming: true,
    waitingForFirstToken: false, historyLoading: false, historyCached: false, historyProgress: 1, activityLabel: 'Generating', sseConnected: true, error: null, artifactRevision: 0,
    hasMore: false, loadingOlder: false, sendMessage: jest.fn(), stop: jest.fn(), retry: jest.fn(), loadOlderHistory: jest.fn(async () => 0),
    queued: [], cancelQueued: jest.fn(),
  }),
}));
jest.mock('../../src/ui/Markdown', () => ({
  Markdown: ({ children }: { children: string }) => {
    const { Text } = require('react-native');
    mockDrawn[children] = (mockDrawn[children] || 0) + 1;
    return <Text>{children}</Text>;
  },
}));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('../../src/components/ArtifactStrip', () => ({ ArtifactStrip: () => null }));
jest.mock('../../src/components/EffortControl', () => ({ EffortControl: () => null }));
jest.mock('../../src/components/chat/useContextFill', () => ({ useContextFill: () => 0.3 }));
jest.mock('../../src/api/inspector', () => ({ inspectorApi: { getVariables: jest.fn(async () => ({ groups: [] })), setVariable: jest.fn() } }));
jest.mock('../../src/hooks/useCommandCompletion', () => ({
  useCommandCompletion: () => ({ visible: false, items: [], selectedIdx: 0, update: jest.fn(), close: jest.fn() }),
}));

import { ChatScreen } from '../../src/screens/ChatScreen';
import { useConnectionStore } from '../../src/store/connection';
import { usePromptStore } from '../../src/store/prompts';
import { ThemeProvider } from '../../src/theme/ThemeContext';

const screen = () => (
  <ThemeProvider statusBar={false}>
    <ChatScreen mode={{ name: 'default', label: 'Default' }} onOpenModes={jest.fn()} onOpenSettings={jest.fn()} onOpenContext={jest.fn()} artifactsVisible={false} />
  </ThemeProvider>
);

it('draws only the streaming message again as its text grows', async () => {
  useConnectionStore.setState({ activeSessionName: 's1', isConnected: true } as never);
  usePromptStore.setState({ session: 's1', queue: [], index: 0, submitting: false, error: null, resolved: {}, chatVisible: false, lastMessageId: null });
  const earlier = [
    { id: 'u0', role: 'user', text: 'First question' },
    { id: 'a0', role: 'assistant', text: 'An earlier answer.' },
    { id: 'u1', role: 'user', text: 'Second question' },
  ];
  mockMessages = [...earlier, { id: 'a1', role: 'assistant', text: 'Wor', streaming: true, turnId: 't' }];
  const ui = render(screen());
  await act(async () => { await Promise.resolve(); });
  expect(ui.getByText('Wor')).toBeTruthy();
  const before = mockDrawn['An earlier answer.'];
  expect(before).toBeGreaterThan(0);

  for (const text of ['Working', 'Working on', 'Working on it']) {
    mockMessages = [...earlier, { id: 'a1', role: 'assistant', text, streaming: true, turnId: 't' }];
    ui.rerender(screen());
  }
  expect(ui.getByText('Working on it')).toBeTruthy();
  expect(mockDrawn['An earlier answer.']).toBe(before);
});
