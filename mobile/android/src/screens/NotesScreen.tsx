// Notes: the server's own Notes page (editor, whiteboard, history, comments, files) in a web
// view, so the phone always matches the computer. The first load carries the device token; the
// server answers with the device cookie the page's own requests use.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import * as Clipboard from 'expo-clipboard';
import { useFocusEffect } from '@react-navigation/native';
import { authHeaders } from '../api/auth';
import { openExternalUrl } from '../api/urlSafety';
import { useConnectionStore } from '../store/connection';
import { useTheme } from '../theme/ThemeContext';
import { ErrorState, useToast } from '../ui';
import { notesPreferencesScript } from './notesWeb';

export function NotesScreen() {
  const baseUrl = useConnectionStore(s => s.baseUrl);
  const { name: themeName, palette, scenery, accentChoice: accent, textScale, baseColors, colors } = useTheme();
  const toast = useToast();
  const web = useRef<WebView>(null);
  const canGoBack = useRef(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const script = useMemo(
    () => notesPreferencesScript({ themeName, palette, scenery, accent, textScale, baseColors }),
    [themeName, palette, scenery, accent, textScale, baseColors],
  );
  // A theme change while the page is open: the script reloads the page, which keeps its note.
  useEffect(() => { web.current?.injectJavaScript(script); }, [script]);

  useFocusEffect(useCallback(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!canGoBack.current) return false;
      web.current?.goBack();
      return true;
    });
    return () => sub.remove();
  }, []));

  const onMessage = (event: WebViewMessageEvent) => {
    let message: { type?: string; text?: string };
    try { message = JSON.parse(event.nativeEvent.data); } catch { return; }
    if (message.type !== 'copy' || typeof message.text !== 'string') return;
    void Clipboard.setStringAsync(message.text).then(() => toast(`Copied ${message.text}`, 'ok'));
  };

  const origin = baseUrl.replace(/\/+$/, '');
  if (failed) {
    return (
      <ErrorState message="Couldn't open Notes. Check the connection and that this phone is paired."
        onRetry={() => { setFailed(false); setAttempt(n => n + 1); }} />
    );
  }
  return (
    <View style={[styles.fill, { backgroundColor: colors.canvas }]}>
      <WebView
        key={`${origin}-${attempt}`}
        ref={web}
        testID="notes-web"
        source={{ uri: `${origin}/api/devices/app-session`, headers: authHeaders(baseUrl) }}
        style={[styles.fill, { backgroundColor: colors.canvas }]}
        originWhitelist={['http://*', 'https://*']}
        javaScriptEnabled
        domStorageEnabled
        sharedCookiesEnabled
        allowFileAccess={false}
        setSupportMultipleWindows={false}
        injectedJavaScriptBeforeContentLoaded={script}
        // Android can miss the early script, so it runs again once the page is there.
        injectedJavaScript={script}
        onMessage={onMessage}
        onNavigationStateChange={state => { canGoBack.current = state.canGoBack; }}
        onError={() => setFailed(true)}
        onHttpError={e => { if (e.nativeEvent.url.includes('/api/devices/app-session')) setFailed(true); }}
        onShouldStartLoadWithRequest={request => {
          // Only the server's own pages stay in the app; other links open in the browser.
          if (request.url.startsWith(`${origin}/`) || request.url === 'about:blank') return true;
          void openExternalUrl(request.url);
          return false;
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
