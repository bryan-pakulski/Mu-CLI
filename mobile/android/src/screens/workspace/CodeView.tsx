// The editor's read view (Cursor-style): a line-number gutter beside syntax-highlighted code on the
// code surface, virtualised by line so long files stay smooth. Colours come from the generated
// `syntax` slots (tokens.json); huge files fall back to flat ink.

import React, { useMemo } from 'react';
import { FlatList, ScrollView, StyleSheet, Text as RNText, View } from 'react-native';
import { highlightLine, type Token } from '../../components/CodeBlock';
import { useTheme } from '../../theme/ThemeContext';
import { fonts, spacing, typeStyle } from '../../theme/tokens';

/** Files longer than this render without highlighting. */
export const HIGHLIGHT_MAX_LINES = 3000;

const MONO = { ...typeStyle('mono-sm'), fontFamily: fonts.mono };
const LINE_H = Number(MONO.lineHeight) || 18;

export function CodeView({ code, language, testID }: { code: string; language: string; testID?: string }) {
  const { colors } = useTheme();
  const lines = useMemo(() => code.split('\n'), [code]);
  const highlight = lines.length <= HIGHLIGHT_MAX_LINES && language !== 'plain';
  const tokens = useMemo<Token[][]>(
    () => lines.map(l => (highlight ? highlightLine(l, language) : [{ text: l, type: 'plain' as const }])),
    [lines, highlight, language],
  );
  const gutter = Math.max(2, String(lines.length).length) * 8 + spacing.md;
  return (
    <View testID={testID} style={[styles.wrap, { backgroundColor: colors.code, borderColor: colors.hairline }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={styles.hContent}>
        <FlatList
          data={tokens}
          keyExtractor={(_l, i) => String(i)}
          initialNumToRender={60}
          windowSize={11}
          getItemLayout={(_d, i) => ({ length: LINE_H, offset: LINE_H * i, index: i })}
          renderItem={({ item, index }) => (
            <View style={styles.line}>
              <RNText testID={`line-${index + 1}`} style={[MONO, styles.num, { width: gutter, color: colors.ink3, borderRightColor: colors.hairline }]}>{index + 1}</RNText>
              <RNText selectable style={[MONO, styles.code, { color: colors.ink }]}>
                {item.map((t, k) => (
                  <RNText key={k} style={{ color: colors.syntax[t.type], fontStyle: t.type === 'comment' ? 'italic' : 'normal' }}>{t.text}</RNText>
                ))}
                {item.length ? null : ' '}
              </RNText>
            </View>
          )}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth },
  hContent: { flexGrow: 1 },
  line: { flexDirection: 'row', height: LINE_H },
  num: { textAlign: 'right', paddingRight: spacing.sm, marginRight: spacing.sm, borderRightWidth: StyleSheet.hairlineWidth },
  code: { paddingRight: spacing.lg },
});
