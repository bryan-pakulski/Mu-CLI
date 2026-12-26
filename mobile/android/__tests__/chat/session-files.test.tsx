// Session files on the phone: tapping one queues the download (with the device token, never the
// browser, which has no token and would be asked to pair) and returns at once; a second tap while
// it is in progress doesn't queue it again; a refusal says why; a failed delete says why; the
// visualization viewer sends the token too.
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

jest.mock('expo-file-system', () => ({
  cacheDirectory: 'file:///cache/',
  makeDirectoryAsync: jest.fn(async () => undefined),
  deleteAsync: jest.fn(async () => undefined),
  createDownloadResumable: jest.fn(),
}));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), canGoBack: () => true }),
  useRoute: () => ({ params: undefined }),
  useFocusEffect: jest.fn(),
  useIsFocused: () => true,
}));
jest.mock('react-native-webview', () => {
  const React = require('react');
  const { View } = require('react-native');
  return { WebView: (props: Record<string, unknown>) => React.createElement(View, { testID: 'webview', ...props }) };
});
jest.mock('../../src/api/urlSafety', () => ({ ...jest.requireActual('../../src/api/urlSafety'), openExternalUrl: jest.fn() }));
jest.mock('../../src/api/artifacts', () => {
  const actual = jest.requireActual('../../src/api/artifacts');
  return { ...actual, artifactsApi: { ...actual.artifactsApi, list: jest.fn(), remove: jest.fn() } };
});
jest.mock('../../src/api/attachments', () => {
  const actual = jest.requireActual('../../src/api/attachments');
  return { ...actual, attachmentsApi: { ...actual.attachmentsApi, list: jest.fn(async () => ({ attachments: [] })), remove: jest.fn() } };
});

import * as FileSystem from 'expo-file-system';
import { ApiError } from '../../src/api/client';
import { artifactsApi } from '../../src/api/artifacts';
import { resetAuthCache, saveToken } from '../../src/api/auth';
import { openExternalUrl } from '../../src/api/urlSafety';
import { MuDownloads } from '../../src/native/muDownloads';
import { ArtifactsScreen } from '../../src/screens/ArtifactsScreen';
import { useConnectionStore } from '../../src/store/connection';
import { useDownloads } from '../../src/store/downloads';
import { ThemeProvider } from '../../src/theme/ThemeContext';
import { ToastHost } from '../../src/ui';

const BASE = 'http://192.168.1.20:30311';
const APK = { artifact_id: 'a1', name: 'mucli-mobile-0.6.0.apk', kind: 'file', size: 90_000_000, mime_type: 'application/vnd.android.package-archive', created_at: 1 };
const VIZ = { artifact_id: 'v1', name: 'chart.html', title: 'Chart', kind: 'visualization', size: 2000, mime_type: 'text/html', created_at: 2 };
const APK_URL = `${BASE}/api/sessions/mucli/artifacts/a1/download`;

/** A transfer the test finishes by hand, so "still in progress" can be observed. */
function heldTransfer(status = 200) {
  let finish: () => void = () => undefined;
  const done = new Promise<void>(resolve => { finish = resolve; });
  (FileSystem.createDownloadResumable as jest.Mock).mockImplementationOnce((_url: string, dest: string) => ({
    downloadAsync: jest.fn(async () => { await done; return { status, uri: dest }; }),
    cancelAsync: jest.fn(async () => undefined),
  }));
  return () => act(async () => { finish(); });
}

beforeEach(async () => {
  jest.clearAllMocks();
  useDownloads.setState({ items: [] });
  resetAuthCache();
  await saveToken(BASE, 'tok-1');
  useConnectionStore.setState({ baseUrl: BASE, activeSessionName: 'mucli', isConnected: true });
  (artifactsApi.list as jest.Mock).mockResolvedValue({ artifacts: [APK, VIZ] });
});

const renderScreen = () => render(<ThemeProvider statusBar={false}><ToastHost><ArtifactsScreen /></ToastHost></ThemeProvider>);

it('queues the download with the device token, saves it to Downloads, never the browser', async () => {
  const finish = heldTransfer();
  const ui = renderScreen();
  await waitFor(() => expect(ui.getByText(APK.name)).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByText(APK.name)); });
  expect(await ui.findByText(`Downloading ${APK.name}`)).toBeTruthy();

  const [url, dest, opts] = (FileSystem.createDownloadResumable as jest.Mock).mock.calls[0];
  expect(url).toBe(APK_URL);
  expect(dest).toMatch(/mucli-mobile-0\.6\.0\.apk$/);
  expect(opts.headers).toEqual({ Authorization: 'Bearer tok-1' });
  expect(useDownloads.getState().items[0]).toMatchObject({ id: APK_URL, status: 'downloading' });

  await finish();
  await waitFor(() => expect(useDownloads.getState().items[0].status).toBe('done'));
  expect(MuDownloads.saveToDownloads).toHaveBeenCalledWith(dest, APK.name, APK.mime_type);
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it('a second tap while it is downloading does not queue it again', async () => {
  const finish = heldTransfer();
  const ui = renderScreen();
  await waitFor(() => expect(ui.getByText(APK.name)).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByText(APK.name)); });
  await act(async () => { fireEvent.press(ui.getByText(APK.name)); });
  expect(await ui.findByText(`${APK.name} is already downloading`)).toBeTruthy();
  expect(FileSystem.createDownloadResumable).toHaveBeenCalledTimes(1);
  expect(useDownloads.getState().items).toHaveLength(1);
  await finish();
});

it('says why when the download is refused, and saves nothing', async () => {
  const finish = heldTransfer(401);
  const ui = renderScreen();
  await waitFor(() => expect(ui.getByText(APK.name)).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByText(APK.name)); });
  await finish();
  await waitFor(() => expect(useDownloads.getState().items[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/needs pairing again/) }));
  expect(MuDownloads.saveToDownloads).not.toHaveBeenCalled();
});

it('deletes after confirming, and reports a refused delete instead of doing nothing', async () => {
  (artifactsApi.remove as jest.Mock).mockRejectedValueOnce(new ApiError(500, 'disk full'));
  const ui = renderScreen();
  await waitFor(() => expect(ui.getByText(APK.name)).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByLabelText('Delete artifact')); });
  await act(async () => { fireEvent.press(ui.getByTestId('server-action-ok')); });
  expect(artifactsApi.remove).toHaveBeenCalledWith('mucli', 'a1');
  expect(await ui.findByText(/Couldn\u2019t delete mucli-mobile-0.6.0.apk: disk full/)).toBeTruthy();

  (artifactsApi.remove as jest.Mock).mockResolvedValueOnce({ ok: true, artifact_id: 'a1' });
  (artifactsApi.list as jest.Mock).mockResolvedValue({ artifacts: [VIZ] });
  await act(async () => { fireEvent.press(ui.getByLabelText('Delete artifact')); });
  await act(async () => { fireEvent.press(ui.getByTestId('server-action-ok')); });
  await waitFor(() => expect(ui.queryByText(APK.name)).toBeNull());
});

it('the visualization viewer sends the device token', async () => {
  const ui = renderScreen();
  await waitFor(() => expect(ui.getByText('Chart')).toBeTruthy());
  await act(async () => { fireEvent.press(ui.getByText('Chart')); });
  const web = ui.getByTestId('webview');
  expect(web.props.source).toMatchObject({ uri: `${BASE}/api/sessions/mucli/artifacts/v1/view`, headers: { Authorization: 'Bearer tok-1' } });
});
