// The list shown above a text field while an "@…" is being typed in it.

import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { api } from '../api/client';
import {
  applyChoice, cursorAfterEdit, findMention, noteChoices, searchTerm,
  type Mention, type NoteChoice,
} from '../api/noteMentions';
import { useTheme } from '../theme/ThemeContext';
import { radii, spacing } from '../theme/tokens';
import { Icon, Pressable, Text } from '../ui';

const ICONS = { up: 'arrow-left', folder: 'folder', note: 'file-text' } as const;

export function NoteMentions({ value, onChangeText }: { value: string; onChangeText: (text: string) => void }) {
  const { colors } = useTheme();
  const previous = useRef(value);
  const [mention, setMention] = useState<Mention | null>(null);
  const [choices, setChoices] = useState<NoteChoice[]>([]);

  useEffect(() => {
    if (previous.current === value) return;
    setMention(findMention(value, cursorAfterEdit(previous.current, value)));
    previous.current = value;
  }, [value]);

  useEffect(() => {
    if (!mention) { setChoices([]); return undefined; }
    let stale = false;
    api.get<Parameters<typeof noteChoices>[1]>(`/api/notes?q=${encodeURIComponent(searchTerm(mention.typed))}`)
      .then(index => { if (!stale) setChoices(noteChoices(mention.typed, index)); })
      .catch(() => { if (!stale) setChoices([]); });
    return () => { stale = true; };
  }, [mention]);

  if (!mention || !choices.length) return null;

  const pick = (choice: NoteChoice) => {
    const next = applyChoice(value, mention, choice);
    // The cursor lands after the inserted text; a folder keeps the picker open there.
    const cursor = next.length - (value.length - mention.end);
    previous.current = next;
    setMention(choice.kind === 'note' ? null : findMention(next, cursor));
    onChangeText(next);
  };

  return (
    <View style={[styles.list, { backgroundColor: colors.raised, borderColor: colors.hairline }]} testID="note-mentions">
      <ScrollView keyboardShouldPersistTaps="always" nestedScrollEnabled>
        {choices.map(choice => (
          <Pressable key={`${choice.kind}:${choice.path}`} onPress={() => pick(choice)} style={styles.item}
            accessibilityRole="button" accessibilityLabel={choice.kind === 'note' ? `Attach note ${choice.path}` : `Open folder ${choice.path || 'top level'}`}>
            <Icon name={ICONS[choice.kind]} size="sm" color={colors.ink2} />
            <Text variant="body" numberOfLines={1} style={{ flex: 1 }}>{choice.label}</Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  list: { maxHeight: 220, borderWidth: StyleSheet.hairlineWidth, borderRadius: radii.md, overflow: 'hidden' },
  item: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.md },
});
