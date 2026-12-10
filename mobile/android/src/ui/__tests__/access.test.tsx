// A session's Access screen on Android: health headline with one row per problem and
// Check again, what the session reaches, its grants, and operator-only settings saved
// through PUT /api/sessions/{name}/access.
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), canGoBack: () => true }),
  useIsFocused: () => true,
}));
jest.mock('../../store/connection', () => {
  const state = { activeSessionName: 'MuNet', isConnected: true, baseUrl: 'http://mu' };
  return { useConnectionStore: (select: (s: typeof state) => unknown) => select(state) };
});

const view = {
  session: 'MuNet',
  folders: ['/home/u/MuNet'],
  settings: { network: true, env: [], ro_paths: [], grant_minutes: null, pci_devices: [], limits: true, unconfined: false },
  health: {
    status: 'fail',
    headline: 'Network is off. Fix below, then check again.',
    problems: [{
      id: 'pasta', title: 'Network (pasta)', detail: 'pasta not found',
      fix: 'Install passt.', command: 'sudo pacman -S passt', affects: ['network'],
    }],
    capabilities: {
      bash: { available: true, reason: '', label: 'Shell works' },
      network: { available: false, reason: 'Network (pasta): pasta not found', label: 'Network off', cause: 'pasta' },
      ssh: { available: true, reason: '', label: 'SSH works' },
    },
  },
  toolchains: ['/home/u/.pyenv'],
  optins: {},
  grants: [{
    id: 'g1', scope: 'MuNet', kind: 'path', target: '/home/u/Downloads', mode: 'ro',
    seconds: 900, reason: 'read the log', status: 'pending', expires_at: null, remaining_seconds: 0,
  }],
};

const mockGet = jest.fn(async () => view);
const mockSave = jest.fn(async (_s: string, patch: Record<string, unknown>) =>
  ({ ...view, settings: { ...view.settings, ...patch } }));
const mockRun = jest.fn(async () => ({}));
const mockApprove = jest.fn(async (_id: string, _decision: Record<string, unknown>) => ({}));
jest.mock('../../api/sandbox', () => {
  const actual = jest.requireActual('../../api/sandbox');
  return {
    ...actual,
    accessApi: {
      get: () => mockGet(),
      save: (s: string, patch: Record<string, unknown>) => mockSave(s, patch),
      devices: async () => [{ address: '0000:04:00.0', name: 'GeForce RTX 3060', driver: 'nvidia', usable: true }],
      subscribe: () => ({ close: jest.fn() }),
    },
    sandboxApi: { ...actual.sandboxApi, run: () => mockRun(), subscribe: () => ({ close: jest.fn() }) },
    grantsApi: {
      ...actual.grantsApi,
      approve: (id: string, d: Record<string, unknown>) => mockApprove(id, d),
      subscribe: () => ({ close: jest.fn() }),
    },
  };
});

import { AccessScreen } from '../../screens/AccessScreen';
import { ThemeProvider } from '../../theme/ThemeContext';

async function renderScreen() {
  const ui = render(<ThemeProvider><AccessScreen /></ThemeProvider>);
  await act(async () => undefined);
  return ui;
}

beforeEach(() => jest.clearAllMocks());

it('leads with the plain health sentence and one row per problem', async () => {
  const ui = await renderScreen();
  expect(ui.getByTestId('access-headline').props.children).toBe('Network is off. Fix below, then check again.');
  expect(ui.getByTestId('access-problem-pasta')).toBeTruthy();
  expect(ui.getByTestId('access-folders')).toBeTruthy();
  expect(ui.getByTestId('access-network').props.value).toBe(true);
});

it('checks again from the session screen', async () => {
  const ui = await renderScreen();
  await act(async () => { fireEvent.press(ui.getByTestId('access-check')); });
  expect(mockRun).toHaveBeenCalledTimes(1);
  expect(mockGet).toHaveBeenCalledTimes(2);
});

it('approves a pending request read-only', async () => {
  const ui = await renderScreen();
  await act(async () => { fireEvent.press(ui.getByTestId('access-approve-ro-g1')); });
  expect(mockApprove).toHaveBeenCalledWith('g1', { mode: 'ro' });
});

it('saves operator settings for this session only', async () => {
  const ui = await renderScreen();
  await act(async () => { fireEvent(ui.getByTestId('access-network'), 'valueChange', false); });
  expect(mockSave).toHaveBeenCalledWith('MuNet', { network: false });
  fireEvent.changeText(ui.getByTestId('access-folders'), '/home/u/.config/orch\n');
  fireEvent.changeText(ui.getByTestId('access-env'), 'MU_ORCH_URL, KUBECONFIG');
  fireEvent.changeText(ui.getByTestId('access-minutes'), '30');
  await act(async () => { fireEvent.press(ui.getByTestId('access-save')); });
  expect(mockSave).toHaveBeenLastCalledWith('MuNet', {
    ro_paths: ['/home/u/.config/orch'], env: ['MU_ORCH_URL', 'KUBECONFIG'], grant_minutes: 30,
  });
});
