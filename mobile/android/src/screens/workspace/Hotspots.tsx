// Hotspots (web Workspace → Hotspots): a churn treemap of the workspace. Tile area is lines
// changed in the window, colour is how often it was committed (log scale). Folders drill down;
// a file lists the commits that touched it. The ranked list carries the exact numbers.

import React, { useMemo, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import type { Churn, Commit } from '../../api/workspace';
import { useTheme } from '../../theme/ThemeContext';
import { radii, spacing } from '../../theme/tokens';
import { Pressable, Row, Rows, Segmented, Text } from '../../ui';
import { buildTree, heat, nodeAt, squarify, type HotNode } from './graph';

export const WINDOWS = ['30', '90', '365'] as const;
export type Window = typeof WINDOWS[number];
const HEAT_ALPHA = [0, 0.16, 0.3, 0.46, 0.64, 0.84];

export function Hotspots({ churn, days, onDays, hotFile, fileLog, onOpenFile, onOpenCommit }: {
  churn: Churn;
  days: Window;
  onDays: (d: Window) => void;
  hotFile: string | null;
  fileLog: Commit[];
  onOpenFile: (path: string | null) => void;
  onOpenCommit: (c: Commit) => void;
}) {
  const { colors } = useTheme();
  const [path, setPath] = useState('');
  const [box, setBox] = useState(0);
  const tree = useMemo(() => buildTree(churn.files), [churn]);
  const node = nodeAt(tree, path);
  const tiles = useMemo(() => squarify((node.children || []).map(n => ({ ...n, value: n.churn })), 0, 0, 100, 100), [node]);
  const crumbs = [{ name: 'root', path: '' }, ...(path ? path.split('/').map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') })) : [])];
  const hot = colors.pigment.rose.pigment;
  const open = (n: HotNode) => { if (n.isDir) { setPath(n.path); onOpenFile(null); } else onOpenFile(n.path); };
  const top = churn.files.slice(0, 15);

  return (
    <View style={styles.gap} testID="hotspots">
      <Segmented<Window> accessibilityLabel="Time window" value={days} onChange={onDays} testID="hot-window"
        options={WINDOWS.map(d => ({ value: d, label: `${d} days`, testID: `hot-days-${d}` }))} />
      <Text variant="caption" tone="ink3">{`${churn.commits} commits · ${churn.files.length} files changed`}</Text>
      {!churn.files.length ? <Text variant="body" tone="ink3">No changes in this window.</Text> : null}

      {churn.files.length ? (
        <>
          <View style={styles.crumbs} accessibilityRole="toolbar" accessibilityLabel="Folder">
            {crumbs.map((c, i) => (
              <React.Fragment key={c.path || 'root'}>
                {i ? <Text variant="monoSm" tone="ink3">/</Text> : null}
                <Pressable onPress={() => setPath(c.path)} disabled={i === crumbs.length - 1} testID={`hot-crumb-${c.name}`}
                  accessibilityRole="link" accessibilityLabel={`Folder ${c.name}`}>
                  <Text variant="monoSm" tone={i === crumbs.length - 1 ? 'ink' : 'accent'}>{c.name}</Text>
                </Pressable>
              </React.Fragment>
            ))}
          </View>
          <View style={[styles.treemap, { height: box || undefined, borderColor: colors.hairline }]}
            onLayout={(e: LayoutChangeEvent) => setBox(Math.min(e.nativeEvent.layout.width, 420))}
            accessibilityLabel="Changed files and folders by lines changed" testID="hot-treemap">
            {box ? tiles.map(t => {
              const bucket = heat(t.commits, tree.commits);
              const big = t.w * t.h > 90;
              return (
                <Pressable key={t.path} testID={`hot-tile-${t.name}`} onPress={() => open(t)}
                  accessibilityLabel={`${t.isDir ? 'Folder' : 'File'} ${t.name}: ${t.churn} lines changed in ${t.commits} commits`}
                  style={[styles.tile, { left: `${t.x}%`, top: `${t.y}%`, width: `${t.w}%`, height: `${t.h}%`, borderColor: colors.surface, backgroundColor: colors.sunken }]}>
                  <View style={[StyleSheet.absoluteFill, { backgroundColor: hot, opacity: HEAT_ALPHA[bucket] }]} />
                  {big ? <Text variant="monoSm" numberOfLines={1}>{`${t.name}${t.isDir ? '/' : ''}`}</Text> : null}
                  {big ? <Text variant="monoSm" tone="ink2">{String(t.churn)}</Text> : null}
                </Pressable>
              );
            }) : null}
          </View>
          <View style={styles.legend} accessibilityLabel="Colour shows how often a file was committed">
            <Text variant="caption" tone="ink3">Area: lines changed · colour: commits</Text>
            {HEAT_ALPHA.slice(1).map((a, i) => (
              <View key={i} style={[styles.swatch, { backgroundColor: colors.sunken }]}>
                <View style={[StyleSheet.absoluteFill, { backgroundColor: hot, opacity: a }]} />
              </View>
            ))}
          </View>
        </>
      ) : null}

      {hotFile ? (
        <View style={styles.gap} testID="hot-file">
          <Text variant="label" numberOfLines={2}>{hotFile}</Text>
          <Rows label="Commits touching this file">
            {fileLog.map(c => (
              <Row key={c.sha} testID={`hot-commit-${c.short}`} title={c.subject} sub={`${c.short} · ${c.author}`}
                when={c.date.slice(0, 10)} onPress={() => onOpenCommit(c)} accessibilityLabel={`Commit ${c.short}: ${c.subject}`} />
            ))}
          </Rows>
        </View>
      ) : null}

      {top.length ? (
        <Rows label="Top files by churn">
          {top.map(f => (
            <Row key={f.path} testID={`hot-rank-${f.path}`} title={f.path} sub={`${f.commits} commits · ${f.authors} ${f.authors === 1 ? 'author' : 'authors'}`}
              when={`${f.churn} lines`} onPress={() => onOpenFile(f.path)} accessibilityLabel={`${f.path}: ${f.churn} lines changed in ${f.commits} commits`} />
          ))}
        </Rows>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  gap: { gap: spacing.sm },
  crumbs: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.xs },
  treemap: { width: '100%', maxWidth: 420, aspectRatio: 1, position: 'relative', borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.sm, overflow: 'hidden' },
  tile: { position: 'absolute', borderWidth: 1, padding: 4, overflow: 'hidden' },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 3, flexWrap: 'wrap' },
  swatch: { width: 14, height: 10, borderRadius: 2, overflow: 'hidden' },
});
