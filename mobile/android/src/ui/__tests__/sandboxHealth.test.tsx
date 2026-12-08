// Settings → Sandbox on Android: the same snapshot as the web and terminal, one row per
// capability and check, re-runnable, and live updates from the `sandbox_health` event.
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useIsFocused: () => true,
}));
jest.mock('../../api/devices', () => ({ devicesApi: { whoami: jest.fn(async () => null) } }));

const degraded = {
  checks: [
    { id: 'bwrap', title: 'Bubblewrap', status: 'ok', detail: '/usr/bin/bwrap', fix: '' },
    { id: 'pasta', title: 'Network (pasta)', status: 'fail', detail: 'pasta not installed', fix: 'Install passt' },
  ],
  capabilities: {
    bash: { available: true, reason: '' },
    network: { available: false, reason: 'pasta not installed' },
  },
};
const healthy = {
  checks: [{ id: 'pasta', title: 'Network (pasta)', status: 'ok', detail: '/usr/bin/pasta', fix: '' }],
  capabilities: { bash: { available: true, reason: '' }, network: { available: true, reason: '' } },
};
let push: ((snap: unknown) => void) | null = null;
const mockRun = jest.fn(async () => healthy);
jest.mock('../../api/sandbox', () => {
  const actual = jest.requireActual('../../api/sandbox');
  return {
    ...actual,
    sandboxApi: {
      get: jest.fn(async () => degraded),
      optins: jest.fn(async () => ({ '/home/u/project': { env: ['MU_ORCH_URL'], ro_paths: ['/home/u/.config/orch'] } })),
      run: () => mockRun(),
      subscribe: (fn: (snap: unknown) => void) => { push = fn; return { close: jest.fn() }; },
    },
  };
});

import { SettingsScreen } from '../../screens/SettingsScreen';
import { ThemeProvider } from '../../theme/ThemeContext';
import { useConnectionStore } from '../../store/connection';
import { healthSummary, checkStatus } from '../../api/sandbox';

const renderScreen = () => render(<ThemeProvider statusBar={false}><SettingsScreen /></ThemeProvider>);

beforeEach(() => {
  mockRun.mockClear();
  push = null;
  useConnectionStore.setState({ isConnected: true, pairingRequired: false, baseUrl: 'http://192.168.1.20:30311' });
});

it('shows each capability and check with the reason something is off', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  expect(ui.getByText('Off: Network.')).toBeTruthy();
  expect(ui.getByTestId('sandbox-cap-network')).toBeTruthy();
  expect(ui.getAllByText(/pasta not installed/).length).toBeGreaterThan(0);
  expect(ui.getByTestId('sandbox-check-pasta')).toBeTruthy();
  expect(ui.getByText(/Install passt/)).toBeTruthy();
});

it('re-runs the checks and shows the new snapshot', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  await act(async () => { fireEvent.press(ui.getByTestId('sandbox-run')); });
  expect(mockRun).toHaveBeenCalledTimes(1);
  expect(ui.getByText('Everything the sandbox needs is installed and working.')).toBeTruthy();
});

it('follows live snapshots pushed by another plane', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  await act(async () => { push?.(healthy); });
  expect(ui.getByText('Everything the sandbox needs is installed and working.')).toBeTruthy();
});

it('maps check status onto the shared vocabulary', () => {
  expect([checkStatus('ok'), checkStatus('warn'), checkStatus('fail')]).toEqual(['done', 'waiting', 'failed']);
  expect(healthSummary(null)).toBe('Checking…');
});


it('lists workspace opt-ins read-only and points to the web to edit them', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  expect(ui.getByTestId('optins-/home/u/project')).toBeTruthy();
  expect(ui.getByText(/env: MU_ORCH_URL · read-only: \/home\/u\/.config\/orch/)).toBeTruthy();
  expect(ui.getByText(/Edit these in Settings → Sandbox on the web/)).toBeTruthy();
  expect(ui.queryByTestId('optins-empty')).toBeNull();
});
