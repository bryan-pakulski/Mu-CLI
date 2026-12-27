// A screenshot or recording the agent shared, shown in place in the chat. The file is loaded with
// this phone's device token; images open full screen, video uses the system controls.
import React, { useState } from 'react';
import { Image, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ResizeMode, Video } from 'expo-av';
import { ArtifactDescriptor, artifactsApi, inlineMediaKind } from '../api/artifacts';
import { downloadServerFile } from '../api/artifactDownload';
import { authHeaders } from '../api/auth';
import { baseUrl } from '../api/client';
import { useTheme } from '../theme/ThemeContext';
import { fontSizes, fontWeights, radii, spacing } from '../theme/tokens';
import { IconButton, ModalFrame, Pressable, Text, useToast } from '../ui';

interface Props {
  artifact: ArtifactDescriptor;
  sessionName: string;
}

function MediaCardImpl({ artifact, sessionName }: Props) {
  const { colors } = useTheme();
  const toast = useToast();
  const [aspectRatio, setAspectRatio] = useState(16 / 9);
  const [failed, setFailed] = useState(false);
  const [fullScreen, setFullScreen] = useState(false);
  const isVideo = inlineMediaKind(artifact) === 'video';
  const title = artifact.title || artifact.name;
  const source = { uri: artifactsApi.viewUrl(sessionName, artifact.artifact_id), headers: authHeaders(baseUrl()) };

  const fit = (width?: number, height?: number) => {
    // Very tall captures are letterboxed instead of filling the whole chat.
    if (width && height) setAspectRatio(Math.max(width / height, 0.75));
  };
  const save = () => {
    toast(downloadServerFile(artifactsApi.downloadUrl(sessionName, artifact.artifact_id), artifact.name, artifact.mime_type).message);
  };

  let media: React.ReactNode;
  if (failed) {
    media = (
      <Pressable onPress={() => setFailed(false)} accessibilityRole="button" accessibilityLabel={`Retry loading ${title}`} style={styles.failed}>
        <Text variant="sm" dim>{`Couldn't load this ${isVideo ? 'recording' : 'image'}. Tap to retry.`}</Text>
      </Pressable>
    );
  } else if (isVideo) {
    media = (
      <Video
        testID="media-video"
        accessibilityLabel={title}
        source={source}
        style={[styles.media, { aspectRatio, backgroundColor: colors.sunken }]}
        useNativeControls
        shouldPlay={false}
        resizeMode={ResizeMode.CONTAIN}
        onReadyForDisplay={event => fit(event.naturalSize?.width, event.naturalSize?.height)}
        onError={() => setFailed(true)}
      />
    );
  } else {
    media = (
      <Pressable onPress={() => setFullScreen(true)} accessibilityRole="button" accessibilityLabel={`Open ${title} full screen`}>
        <Image
          testID="media-image"
          source={source}
          style={[styles.media, { aspectRatio, backgroundColor: colors.sunken }]}
          resizeMode="contain"
          onLoad={event => fit(event.nativeEvent.source?.width, event.nativeEvent.source?.height)}
          onError={() => setFailed(true)}
        />
      </Pressable>
    );
  }

  return (
    <>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.hairline }]}>
        <View style={styles.header}>
          <View style={styles.titleWrap}>
            <Text variant="xs" dim style={styles.eyebrow}>{isVideo ? 'Recording' : 'Capture'}</Text>
            <Text numberOfLines={1} style={[styles.title, { color: colors.ink }]}>{title}</Text>
          </View>
          <IconButton icon="download" label={`Save ${title}`} onPress={save} />
        </View>
        {media}
      </View>
      {isVideo ? null : (
        <ModalFrame transparent={false} visible={fullScreen} animationType="fade" presentationStyle="fullScreen"
          statusBarTranslucent onRequestClose={() => setFullScreen(false)}>
          <SafeAreaView style={[styles.fullScreen, { backgroundColor: colors.canvas }]}>
            <View style={styles.header}>
              <Text numberOfLines={1} style={[styles.titleWrap, styles.title, { color: colors.ink }]}>{title}</Text>
              <IconButton icon="x" label="Close full-screen image" onPress={() => setFullScreen(false)} />
            </View>
            {fullScreen ? <Image source={source} style={styles.fullScreen} resizeMode="contain" accessibilityLabel={title} /> : null}
          </SafeAreaView>
        </ModalFrame>
      )}
    </>
  );
}

export const MediaCard = React.memo(MediaCardImpl, (a, b) =>
  a.sessionName === b.sessionName && a.artifact.artifact_id === b.artifact.artifact_id);

const styles = StyleSheet.create({
  card: { marginHorizontal: spacing.base, marginVertical: spacing.sm, borderRadius: radii.panel, borderWidth: 1, overflow: 'hidden' },
  header: { minHeight: 54, paddingHorizontal: spacing.md, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  titleWrap: { flex: 1, minWidth: 0 },
  eyebrow: { fontWeight: fontWeights.semibold, marginBottom: 2 },
  title: { fontSize: fontSizes.base, fontWeight: fontWeights.semibold },
  media: { width: '100%' },
  failed: { minHeight: 96, alignItems: 'center', justifyContent: 'center', padding: spacing.lg },
  fullScreen: { flex: 1 },
});
