// Settings → Sandbox access on Android: pending requests can be approved read-only, approved
// or denied; active grants show time left and Revoke; live updates arrive as `sandbox_grant`.
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useIsFocused: () => true,
}));
jest.mock('../../api/devices', () => ({ devicesApi: { whoami: jest.fn(async () => null) } }));

const pending = {
  id: 'g-pending', scope: 'sess', kind: 'path', target: '/home/me/Downloads', mode: 'rw',
  seconds: 900, reason: 'read the build log', status: 'pending', expires_at: null, remaining_seconds: 0,
};
const active = {
  id: 'g-active', scope: 'sess', kind: 'ssh', target: 'agent', mode: 'ro',
  seconds: 900, reason: 'git push', status: 'active', expires_at: 0, remaining_seconds: 600,
};
let pushGrant: ((grant: unknown, event: string) => void) | null = null;
const mockApprove = jest.fn(async (id: string, decision: Record<string, unknown>) => ({ ...pending, id, status: 'active', mode: decision.mode ?? 'rw', remaining_seconds: 900 }));
const mockDeny = jest.fn(async (id: string) => ({ ...pending, id, status: 'denied' }));
const mockRevoke = jest.fn(async (id: string) => ({ ...active, id, status: 'revoked' }));
jest.mock('../../api/sandbox', () => {
  const actual = jest.requireActual('../../api/sandbox');
  return {
    ...actual,
    sandboxApi: {
      get: jest.fn(async () => ({ checks: [], capabilities: {} })),
      optins: jest.fn(async () => ({})),
      run: jest.fn(),
      subscribe: () => ({ close: jest.fn() }),
    },
    grantsApi: {
      list: jest.fn(async () => [pending, active]),
      approve: (id: string, decision: Record<string, unknown>) => mockApprove(id, decision),
      deny: (id: string) => mockDeny(id),
      revoke: (id: string) => mockRevoke(id),
      subscribe: (fn: (grant: unknown, event: string) => void) => { pushGrant = fn; return { close: jest.fn() }; },
    },
  };
});

import { SettingsScreen } from '../../screens/SettingsScreen';
import { ThemeProvider } from '../../theme/ThemeContext';
import { useConnectionStore } from '../../store/connection';
import { describeGrant, mergeGrant, remainingLabel, type SandboxGrant } from '../../api/sandbox';

const renderScreen = () => render(<ThemeProvider statusBar={false}><SettingsScreen /></ThemeProvider>);

beforeEach(() => {
  mockApprove.mockClear();
  mockDeny.mockClear();
  mockRevoke.mockClear();
  pushGrant = null;
  useConnectionStore.setState({ isConnected: true, pairingRequired: false, baseUrl: 'http://192.168.1.20:30311' });
});

it('lists pending requests with their reason and active grants with time left', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  expect(ui.getByText(/Downloads/)).toBeTruthy();
  expect(ui.getByText(/read the build log/)).toBeTruthy();
  expect(ui.getByText(/SSH agent, config read-only/)).toBeTruthy();
  expect(ui.getByText(/10 min left/)).toBeTruthy();
  expect(ui.getByTestId('grant-approve-g-pending')).toBeTruthy();
  expect(ui.getByTestId('grant-revoke-g-active')).toBeTruthy();
});

it('approves read-only, denies and revokes through the operator API', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  await act(async () => { fireEvent.press(ui.getByTestId('grant-approve-ro-g-pending')); });
  expect(mockApprove).toHaveBeenCalledWith('g-pending', { mode: 'ro' });
  await act(async () => { fireEvent.press(ui.getByTestId('grant-revoke-g-active')); });
  expect(mockRevoke).toHaveBeenCalledWith('g-active');
  expect(ui.queryByTestId('grant-revoke-g-active')).toBeNull();
});

it('denies a request and drops it from the list', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  await act(async () => { fireEvent.press(ui.getByTestId('grant-deny-g-pending')); });
  expect(mockDeny).toHaveBeenCalledWith('g-pending');
  expect(ui.queryByTestId('grant-approve-g-pending')).toBeNull();
});

it('applies live grant events from other planes', async () => {
  const ui = renderScreen();
  await act(async () => undefined);
  await act(async () => { pushGrant?.({ ...active, status: 'expired' }, 'expire'); });
  expect(ui.queryByTestId('grant-revoke-g-active')).toBeNull();
  await act(async () => { pushGrant?.({ ...pending, id: 'g-new', target: '/srv/data' }, 'request'); });
  expect(ui.getByTestId('grant-approve-g-new')).toBeTruthy();
});

it('describes grants and keeps only live ones when merging', () => {
  expect(describeGrant(pending as SandboxGrant)).toBe('/home/me/Downloads · read-write');
  expect(describeGrant({ ...pending, kind: 'port', target: '30311' } as SandboxGrant)).toBe('Port 30311');
  expect(remainingLabel(3700)).toBe('1 h 2 min left');
  const list = mergeGrant([pending as SandboxGrant], active as SandboxGrant);
  expect(list.map(g => g.id)).toEqual(['g-active', 'g-pending']);
  expect(mergeGrant(list, { ...(active as SandboxGrant), status: 'revoked' }).map(g => g.id)).toEqual(['g-pending']);
});
