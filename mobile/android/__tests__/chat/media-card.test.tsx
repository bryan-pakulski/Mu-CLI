// Screenshots and recordings the agent shares appear in the chat, loaded with the device token.
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { Image } from 'react-native';

jest.mock('expo-av', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    ResizeMode: { CONTAIN: 'contain' },
    Video: (props: Record<string, unknown>) => React.createElement(View, { ...props, testID: 'video' }),
  };
});
jest.mock('../../src/api/artifactDownload', () => ({ downloadServerFile: jest.fn(() => ({ message: 'Downloading' })) }));

import { inlineMediaKind, type ArtifactDescriptor } from '../../src/api/artifacts';
import type { SessionHistoryTurn } from '../../src/api/sessions';
import { resetAuthCache, saveToken } from '../../src/api/auth';
import { MediaCard } from '../../src/components/MediaCard';
import { historyToMessages } from '../../src/hooks/useChatSession';
import { useConnectionStore } from '../../src/store/connection';
import { ThemeProvider } from '../../src/theme/ThemeContext';
import { ToastHost } from '../../src/ui';

const BASE = 'http://192.168.1.20:30311';
const file = (id: string, mime_type: string, display: 'inline' | 'download' = 'inline'): ArtifactDescriptor => ({
  artifact_id: id, name: `${id}.bin`, size: 10, mime_type, created_at: 1, download_url: '', kind: 'file', display,
});
const source = (id: string) => ({ uri: `${BASE}/api/sessions/mucli/artifacts/${id}/view`, headers: { Authorization: 'Bearer tok-1' } });
const show = (artifact: ArtifactDescriptor) => render(
  <ThemeProvider statusBar={false}><ToastHost><MediaCard artifact={artifact} sessionName="mucli" /></ToastHost></ThemeProvider>,
);

beforeEach(async () => {
  resetAuthCache();
  await saveToken(BASE, 'tok-1');
  useConnectionStore.setState({ baseUrl: BASE, activeSessionName: 'mucli', isConnected: true });
});

it('only inline PNG, JPEG, MP4 and WebM files count as media', () => {
  expect(inlineMediaKind(file('a', 'image/png'))).toBe('image');
  expect(inlineMediaKind(file('a', 'video/webm; codecs=vp9'))).toBe('video');
  expect(inlineMediaKind(file('a', 'image/svg+xml'))).toBeNull();
  expect(inlineMediaKind(file('a', 'image/png', 'download'))).toBeNull();
});

it('history restores captures in place and leaves ordinary files out', () => {
  const turns = [{ index: 1, role: 'tool', parts: [
    { type: 'artifact', artifact: file('clip', 'video/mp4') },
    { type: 'artifact', artifact: file('apk', 'application/vnd.android.package-archive', 'download') },
  ] }] as unknown as SessionHistoryTurn[];
  expect(historyToMessages(turns).map(m => m.artifact?.artifact_id)).toEqual(['clip']);
});

it('plays a recording with controls, signed in as this device', () => {
  const video = show(file('clip', 'video/mp4')).getByTestId('video');
  expect(video.props.source).toMatchObject(source('clip'));
  expect(video.props.useNativeControls).toBe(true);
});

it('shows an image signed in as this device, and offers a retry when it fails', async () => {
  const ui = show(file('shot', 'image/png'));
  const image = ui.UNSAFE_getAllByType(Image)[0];
  expect(image.props.source).toMatchObject(source('shot'));
  await act(async () => { fireEvent(image, 'error'); });
  await act(async () => { fireEvent.press(ui.getByLabelText(/^Retry loading/)); });
  expect(ui.UNSAFE_getAllByType(Image)[0].props.source).toMatchObject(source('shot'));
});
