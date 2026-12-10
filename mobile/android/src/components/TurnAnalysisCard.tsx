// Context → Turns (GET /api/memory/turns; web turn_analysis.js): which model ran each turn, how
// full its context got, what it cost and how many tokens went in and out. Aligned bar panels share
// the x axis (turn number): peak context (% of the window) on top, then cost, tokens in and tokens
// out, each scaled to its own largest turn and coloured by the turn's main model.
// Turns saved before model/context tracking show a hollow baseline tick (missing, not 0%).
// Tap a turn for its details; the insights and the per-model legend sit beside the chart.
import React, { useMemo, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Line, Rect } from 'react-native-svg';
import type { TurnAnalysis, TurnAnalysisTurn } from '../api/memory';
import { useTheme } from '../theme/ThemeContext';
import { spacing } from '../theme/tokens';
import { Text } from '../ui';
import { formatTokenCount, formatUsd } from '../ui/turnStats';

const CTX_H = 88;
const VALUE_H = 56;
const GAP = 14;

type ValueField = 'cost' | 'input' | 'output';

const VALUE_PANELS: { label: string; field: ValueField; fmt: (v: number) => string }[] = [
  { label: 'Cost', field: 'cost', fmt: formatUsd },
  { label: 'Tokens in', field: 'input', fmt: formatTokenCount },
  { label: 'Tokens out', field: 'output', fmt: formatTokenCount },
];

export function describeTurn(t: TurnAnalysisTurn): string {
  const parts = [`Turn ${t.n}`, t.model || 'model not recorded', formatUsd(t.cost)];
  parts.push(t.context_pct == null
    ? 'context not recorded'
    : `${Math.round(t.context_pct)}% context (${formatTokenCount(t.context_tokens || 0)} of ${formatTokenCount(t.context_limit || 0)})`);
  parts.push(`${formatTokenCount(t.input || 0)} in`, `${formatTokenCount(t.output || 0)} out`);
  if (t.tool_calls) parts.push(`${t.tool_calls} tool call${t.tool_calls === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

export function TurnAnalysisCard({ data }: { data: TurnAnalysis | null }) {
  const { colors } = useTheme();
  const [width, setWidth] = useState(0);
  const turns = data?.turns ?? [];
  const [selected, setSelected] = useState<number | null>(null);
  const active = turns.find(t => t.n === selected) ?? turns[turns.length - 1];

  const colourOf = useMemo(() => {
    const map: Record<string, string> = {};
    (data?.models ?? []).forEach((m, i) => { map[m.model] = colors.series[i % colors.series.length].pigment; });
    return (model: string | null) => (model && map[model]) || colors.ink3;
  }, [data, colors]);

  if (!data || !turns.length) {
    return <Text variant="caption" tone="ink3" testID="turns-empty">No finished turns yet. Each turn adds its model, context use and cost here.</Text>;
  }

  const step = width > 0 ? width / turns.length : 0;
  const barW = Math.max(1, Math.min(14, step * 0.72));
  const maxOf = (field: ValueField) => Math.max(...turns.map(t => Number(t[field]) || 0)) || 1;
  const panels = VALUE_PANELS.map((p, i) => ({ ...p, max: maxOf(p.field), top: CTX_H + GAP + i * (VALUE_H + GAP) }));
  const height = panels[panels.length - 1].top + VALUE_H;
  const { totals } = data;
  const panelTitle = (label: string, max: string, testID: string, top: number) => (
    <View style={[styles.panelHead, { top }]} pointerEvents="none" testID={testID}>
      <Text variant="caption" tone="ink3">{label}</Text>
      <Text variant="caption" tone="ink3" numeric>{max}</Text>
    </View>
  );

  return (
    <View style={styles.card} testID="turn-analysis">
      <Text variant="caption" tone="ink2" numeric testID="turns-summary">
        {`${totals.turns} turn${totals.turns === 1 ? '' : 's'}${totals.all_turns > totals.turns ? ` (latest of ${totals.all_turns})` : ''} · ${formatUsd(totals.cost)} · ${formatTokenCount(totals.input || 0)} in · ${formatTokenCount(totals.output || 0)} out`}
      </Text>
      {data.insights.length ? (
        <View style={styles.insights} accessibilityLabel="Insights">
          {data.insights.map(i => (
            <Text key={i.kind} variant="body" testID={`insight-${i.kind}`}>{`• ${i.text}`}</Text>
          ))}
        </View>
      ) : null}
      <View onLayout={(e: LayoutChangeEvent) => setWidth(Math.floor(e.nativeEvent.layout.width))} testID="turns-chart">
        {width > 0 ? (
          <View>
            <Svg width={width} height={height} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              {[0, 0.5, 1].map(f => (
                <Line key={`c${f}`} x1={0} x2={width} y1={CTX_H - CTX_H * f} y2={CTX_H - CTX_H * f} stroke={colors.hairline} strokeWidth={1} />
              ))}
              {panels.map(p => (
                <Line key={`b${p.field}`} x1={0} x2={width} y1={p.top + VALUE_H} y2={p.top + VALUE_H} stroke={colors.hairline} strokeWidth={1} />
              ))}
              {turns.map((t, i) => {
                const x = step * i + (step - barW) / 2;
                const colour = colourOf(t.model);
                const isActive = active?.n === t.n;
                const opacity = isActive ? 1 : 0.8;
                const ctxH = t.context_pct == null ? 0 : Math.max(1, CTX_H * Math.min(100, t.context_pct) / 100);
                return (
                  <React.Fragment key={t.n}>
                    {t.context_pct == null
                      ? <Rect x={x} y={CTX_H - 3} width={barW} height={3} fill="none" stroke={colors.ink3} strokeWidth={1} />
                      : <Rect x={x} y={CTX_H - ctxH} width={barW} height={ctxH} fill={colour} opacity={opacity} />}
                    {panels.map(p => {
                      const v = Number(t[p.field]) || 0;
                      const h = v > 0 ? Math.max(1, VALUE_H * v / p.max) : 0;
                      return h ? <Rect key={p.field} x={x} y={p.top + VALUE_H - h} width={barW} height={h} fill={colour} opacity={opacity} /> : null;
                    })}
                    {isActive ? <Rect x={step * i} y={0} width={step} height={height} fill="none" stroke={colors.ink} strokeWidth={1} /> : null}
                    <Rect x={step * i} y={0} width={step} height={height} fill="transparent" onPress={() => setSelected(t.n)} />
                  </React.Fragment>
                );
              })}
            </Svg>
            {panelTitle('Peak context', '0–100%', 'turns-panel-context', 0)}
            {panels.map(p => panelTitle(p.label, `max ${p.fmt(p.max)}`, `turns-panel-${p.field}`, p.top))}
          </View>
        ) : null}
      </View>
      <View style={styles.axis}>
        <Text variant="caption" tone="ink3" numeric>{`Turn ${turns[0].n}`}</Text>
        <Text variant="caption" tone="ink3" numeric>{`Turn ${turns[turns.length - 1].n}`}</Text>
      </View>
      {active ? <Text variant="caption" tone="ink2" numeric accessibilityLiveRegion="polite" testID="turn-detail">{describeTurn(active)}</Text> : null}
      <View style={styles.legend} accessibilityLabel="Models">
        {data.models.map(m => (
          <View key={m.model} style={styles.key} testID={`turn-model-${m.model}`}>
            <View style={[styles.swatch, { backgroundColor: colourOf(m.model) }]} />
            <Text variant="label" numberOfLines={1} style={styles.keyText}>{m.model}</Text>
            <Text variant="caption" tone="ink3" numeric>
              {`${m.turns} turn${m.turns === 1 ? '' : 's'} · ${formatUsd(m.cost)} · ${formatUsd(m.avg_cost)}/turn${m.avg_context_pct == null ? '' : ` · avg ${Math.round(m.avg_context_pct)}%`}`}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  insights: { gap: spacing.xs },
  panelHead: { position: 'absolute', left: 0, right: 0, flexDirection: 'row', justifyContent: 'space-between' },
  axis: { flexDirection: 'row', justifyContent: 'space-between' },
  legend: { gap: spacing.xs },
  key: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
  keyText: { flexShrink: 1 },
  swatch: { width: 10, height: 10, borderRadius: 5 },
});
