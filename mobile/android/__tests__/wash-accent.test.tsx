// Accent picker (tokens.json accents): Automatic keeps each destination's own accent (or the
// scenery pack's); a chosen accent recolours the accent and every destination, in every palette
// and scenery. The choice is stored per device and offered in Settings.
import React from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render } from '@testing-library/react-native';

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
  useIsFocused: () => true,
}));
jest.mock('../src/api/devices', () => ({ devicesApi: { whoami: jest.fn(async () => null) } }));

import { SettingsScreen } from '../src/screens/SettingsScreen';
import { ACCENT_STORAGE_KEY, ThemeProvider, parseAccent, useTheme } from '../src/theme/ThemeContext';
import { ACCENTS, DESTINATIONS, PALETTES, SCENERY, accentLabel, washColors } from '../src/theme/tokens';
import { accents as accentTokens, destination as destinationTokens } from '../src/theme/wash.generated';
import { useConnectionStore } from '../src/store/connection';

const setItem = AsyncStorage.setItem as jest.Mock;
const getItem = AsyncStorage.getItem as jest.Mock;
let theme: ReturnType<typeof useTheme>;
function Probe() { theme = useTheme(); return null; }

beforeEach(() => {
  setItem.mockClear();
  getItem.mockReset();
  getItem.mockImplementation(async () => null);
  useConnectionStore.setState({ isConnected: false, pairingRequired: false, baseUrl: 'http://127.0.0.1:30311' });
});

it('offers twelve accents from the design tokens and reads anything else as Automatic', () => {
  expect(ACCENTS).toEqual(accentTokens.map(a => a.name));
  expect(ACCENTS).toHaveLength(12);
  expect(new Set(ACCENTS).size).toBe(12);
  expect(parseAccent('jade')).toBe('jade');
  expect(parseAccent('auto')).toBeNull();
  expect(parseAccent('chartreuse')).toBeNull();
  expect(accentLabel(null)).toBe('Automatic');
});

it('a chosen accent recolours the accent and every destination, in every palette and scenery', () => {
  for (const side of ['paper', 'dusk'] as const) {
    for (const palette of [null, ...PALETTES]) {
      for (const scenery of [null, ...SCENERY]) {
        for (const accent of ACCENTS) {
          const colors = washColors(side, palette, scenery, accent);
          expect(colors.accent.pigment).toMatch(/^#[0-9A-F]{6}$/i);
          for (const d of DESTINATIONS) expect(colors.destination[d]).toEqual(colors.accent);
        }
      }
    }
  }
  // Every accent is its own colour.
  const pigments = ACCENTS.map(a => washColors('paper', null, null, a).accent.pigment);
  expect(new Set(pigments).size).toBe(12);
});

it('Automatic leaves each destination its own accent', () => {
  const colors = washColors('paper');
  for (const d of DESTINATIONS) {
    expect(colors.destination[d]).toEqual(colors.pigment[destinationTokens[d].accent as keyof typeof colors.pigment]);
  }
});

it('a stored accent applies on launch', async () => {
  getItem.mockImplementation(async (key: string) => (key === ACCENT_STORAGE_KEY ? 'ember' : null));
  render(<ThemeProvider statusBar={false}><Probe /></ThemeProvider>);
  await act(async () => { await Promise.resolve(); });
  expect(theme.accentChoice).toBe('ember');
  expect(theme.accent).toEqual(washColors(theme.name, null, null, 'ember').accent);
});

it('Settings lists Automatic and every accent; a tap applies and stores it, Automatic restores the default', async () => {
  const screen = render(<ThemeProvider statusBar={false}><SettingsScreen /><Probe /></ThemeProvider>);
  await act(async () => { await Promise.resolve(); });
  expect(screen.getByTestId('accent-auto')).toBeTruthy();
  for (const name of ACCENTS) expect(screen.getByTestId(`accent-${name}`)).toBeTruthy();
  const chatDefault = theme.accent;

  fireEvent.press(screen.getByTestId('accent-indigo'));
  expect(setItem).toHaveBeenCalledWith(ACCENT_STORAGE_KEY, 'indigo');
  expect(theme.accentChoice).toBe('indigo');
  expect(theme.accent).toEqual(washColors(theme.name, null, null, 'indigo').accent);
  expect(screen.getByTestId('accent-indigo').props.accessibilityState).toEqual(expect.objectContaining({ selected: true }));

  fireEvent.press(screen.getByTestId('accent-auto'));
  expect(setItem).toHaveBeenLastCalledWith(ACCENT_STORAGE_KEY, 'auto');
  expect(theme.accentChoice).toBeNull();
  expect(theme.accent).toEqual(chatDefault);
});
