// The download queue on screen: a small pill while anything is queued, downloading or just
// finished, and a sheet listing every download with its progress and actions (open, cancel,
// retry, remove). Finished files are in Downloads/Mu.
import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { isActive, useDownloads, type Download } from '../store/downloads';
import { useTheme } from '../theme/ThemeContext';
import { radii, spacing } from '../theme/tokens';
import { Button } from '../ui/Button';
import { useToast } from '../ui/Feedback';
import { Icon } from '../ui/Icon';
import { ProgressBar } from '../ui/Progress';
import { Pressable } from '../ui/Pressable';
import { Sheet } from '../ui/Sheet';
import { Text } from '../ui/Text';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function describe(d: Download): string {
  switch (d.status) {
    case 'queued': return 'Waiting';
    case 'downloading':
      return d.total ? `${formatBytes(d.received)} of ${formatBytes(d.total)}` : d.received ? formatBytes(d.received) : 'Starting';
    case 'saving': return 'Saving to Downloads';
    case 'done': return 'In Downloads/Mu';
    case 'cancelled': return 'Cancelled';
    case 'failed': return d.error || 'Failed';
  }
}

function Row({ item }: { item: Download }) {
  const toast = useToast();
  const { cancel, retry, remove, open } = useDownloads.getState();
  const openIt = () => {
    open(item.id).then(result => {
      if (result === 'needs-install-permission') toast('Allow installs from Mu, then tap Open again.', 'attention');
      else if (result === 'no-app') toast(`No app on this phone opens ${item.name}. It's in Downloads/Mu.`, 'attention');
    }).catch(e => toast(e instanceof Error ? e.message : String(e), 'danger'));
  };
  const progress = item.status === 'downloading' && item.total ? item.received / item.total : item.status === 'done' ? 1 : null;
  return (
    <View style={styles.row} testID={`download-${item.name}`}>
      <View style={styles.rowText}>
        <Text variant="body" numberOfLines={1}>{item.name}</Text>
        <Text variant="caption" tone={item.status === 'failed' ? 'danger' : 'ink3'} numberOfLines={2} testID={`download-${item.name}-status`}>
          {describe(item)}
        </Text>
        {isActive(item) ? <ProgressBar value={progress} accessibilityLabel={`${item.name} progress`} style={styles.bar} /> : null}
      </View>
      {item.status === 'done' ? <Button small label="Open" icon="external-link" onPress={openIt} testID={`download-${item.name}-open`} /> : null}
      {item.status === 'failed' || item.status === 'cancelled'
        ? <Button small variant="ghost" label="Retry" icon="rotate-ccw" onPress={() => retry(item.id)} testID={`download-${item.name}-retry`} /> : null}
      {isActive(item)
        ? <Button small variant="ghost" label="Cancel" icon="x" onPress={() => cancel(item.id)} testID={`download-${item.name}-cancel`} />
        : <Button small variant="ghost" icon="x" accessibilityLabel={`Remove ${item.name} from the list`} onPress={() => remove(item.id)} testID={`download-${item.name}-remove`} />}
    </View>
  );
}

export function DownloadsTray() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const items = useDownloads(state => state.items);
  const clearFinished = useDownloads(state => state.clearFinished);
  const [open, setOpen] = useState(false);
  if (!items.length) return null;

  const active = items.filter(isActive);
  const busy = active.find(d => d.status === 'downloading' && d.total);
  const label = active.length
    ? `${active.length} downloading${busy ? ` · ${Math.round((busy.received / (busy.total || 1)) * 100)}%` : ''}`
    : `${items.length} download${items.length === 1 ? '' : 's'}`;

  return (
    <>
      <Pressable onPress={() => setOpen(true)} accessibilityRole="button" accessibilityLabel={`Downloads: ${label}`}
        testID="downloads-pill"
        style={[styles.pill, { bottom: insets.bottom + spacing['2xl'] * 2, backgroundColor: colors.surface, borderColor: colors.hairline }]}>
        <Icon name={active.length ? 'download' : 'check'} size="sm" />
        <Text variant="caption">{label}</Text>
      </Pressable>
      <Sheet visible={open} onClose={() => setOpen(false)} title="Downloads" testID="downloads-sheet"
        footer={items.some(d => !isActive(d)) ? <Button variant="ghost" label="Clear finished" onPress={clearFinished} testID="downloads-clear" /> : undefined}>
        {items.map(item => <Row key={item.id} item={item} />)}
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create({
  pill: {
    position: 'absolute', right: spacing.lg, flexDirection: 'row', alignItems: 'center', gap: spacing.xs,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radii.pill, borderWidth: StyleSheet.hairlineWidth,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  bar: { marginTop: spacing.xs },
});
