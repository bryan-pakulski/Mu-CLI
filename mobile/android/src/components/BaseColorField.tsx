// Settings → Appearance → background colour: a few swatches, or any #rrggbb.

import React, { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import type { BaseSide } from '../theme/baseColor';
import { useTheme } from '../theme/ThemeContext';
import { radii, spacing } from '../theme/tokens';
import { Button, Pressable, Text, TextField } from '../ui';

const SWATCHES: Record<BaseSide, string[]> = {
  paper: ['#ffffff', '#f7f3ea', '#eef2f7', '#eef5ee', '#f6eef2'],
  dusk: ['#000000', '#111111', '#14181f', '#101a16', '#1e1826'],
};

export function BaseColorField({ side, label, value, onChange }: {
  side: BaseSide; label: string; value: string | null; onChange: (side: BaseSide, hex: string | null) => void;
}) {
  const { colors } = useTheme();
  const [text, setText] = useState(value ?? '');
  useEffect(() => setText(value ?? ''), [value]);
  const edit = (next: string) => {
    setText(next);
    if (/^#[0-9a-f]{6}$/i.test(next.trim())) onChange(side, next.trim().toLowerCase());
  };
  return (
    <View style={styles.field} testID={`base-color-${side}`}>
      <Text variant="label">{label}</Text>
      <View style={styles.row}>
        {SWATCHES[side].map(hex => (
          <Pressable key={hex} onPress={() => onChange(side, hex)} accessibilityRole="button"
            accessibilityLabel={`${label} ${hex}`} testID={`base-color-${side}-${hex}`}
            style={[styles.swatch, { backgroundColor: hex, borderColor: value === hex ? colors.accent.ink : colors.hairline, borderWidth: value === hex ? 2 : 1 }]}>
            {null}
          </Pressable>
        ))}
      </View>
      <View style={styles.row}>
        <View style={styles.input}>
          <TextField accessibilityLabel={`${label} hex colour`} placeholder="#rrggbb" value={text} onChangeText={edit} autoCapitalize="none" />
        </View>
        <Button label="Reset" variant="ghost" onPress={() => onChange(side, null)} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  field: { gap: spacing.xs },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  input: { flex: 1 },
  swatch: { width: 40, height: 40, borderRadius: radii.pill },
});
