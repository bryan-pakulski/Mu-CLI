// Context → Turns (TurnAnalysisCard): the summary, the server's insights, one model key per model,
// a details line for the latest turn that follows a tapped bar, and missing context read as
// "not recorded" rather than 0%.
import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

import { TurnAnalysisCard, describeTurn } from '../src/components/TurnAnalysisCard';
import type { TurnAnalysis } from '../src/api/memory';
import { ThemeProvider } from '../src/theme/ThemeContext';

const turn = (n: number, model: string | null, cost: number, context_pct: number | null) => ({
  index: n * 2, n, model, models: model ? { [model]: 1 } : {}, cost, input: 1000, output: 100, tool_calls: n,
  context_pct, context_tokens: context_pct == null ? null : context_pct * 1000, context_limit: context_pct == null ? null : 100000,
  preview: `message ${n}`,
});

const data: TurnAnalysis = {
  turns: [turn(1, null, 0.01, null), turn(2, 'small', 0.02, 20), turn(3, 'big', 0.5, 85)],
  models: [
    { model: 'big', turns: 1, cost: 0.5, avg_cost: 0.5, avg_context_pct: 85 },
    { model: 'small', turns: 1, cost: 0.02, avg_cost: 0.02, avg_context_pct: 20 },
  ],
  insights: [{ kind: 'costliest_turn', text: 'Turn 3 was the most expensive.' }],
  totals: { turns: 3, all_turns: 3, cost: 0.53, input: 3000, output: 300 },
};

const wrap = (ui: React.ReactElement) => render(<ThemeProvider statusBar={false}>{ui}</ThemeProvider>);

it('shows an empty note until a turn finishes', () => {
  const view = wrap(<TurnAnalysisCard data={null} />);
  expect(view.getByTestId('turns-empty')).toBeTruthy();
});

it('shows the summary, insights, a key per model and the latest turn', () => {
  const view = wrap(<TurnAnalysisCard data={data} />);
  expect(view.getByTestId('turns-summary')).toBeTruthy();
  expect(view.getByTestId('insight-costliest_turn').props.children).toContain('Turn 3');
  expect(view.getByTestId('turn-model-big')).toBeTruthy();
  expect(view.getByTestId('turn-model-small')).toBeTruthy();
  expect(view.getByTestId('turn-detail').props.children).toBe(describeTurn(data.turns[2]));
});

it('a turn without recorded context says so instead of showing 0%', () => {
  expect(describeTurn(data.turns[0])).toContain('context not recorded');
  expect(describeTurn(data.turns[0])).not.toContain('0%');
  expect(describeTurn(data.turns[2])).toContain('85%');
});

it('lays out a bar per turn once measured', () => {
  const view = wrap(<TurnAnalysisCard data={data} />);
  fireEvent(view.getByTestId('turns-chart'), 'layout', { nativeEvent: { layout: { width: 300, height: 200 } } });
  expect(view.getByTestId('turn-detail')).toBeTruthy();
});

it('tokens in and out get their own panels and show in the turn details', () => {
  const view = wrap(<TurnAnalysisCard data={data} />);
  fireEvent(view.getByTestId('turns-chart'), 'layout', { nativeEvent: { layout: { width: 300, height: 200 } } });
  for (const id of ['context', 'cost', 'input', 'output']) expect(view.getByTestId(`turns-panel-${id}`)).toBeTruthy();
  expect(describeTurn(data.turns[2])).toContain('1.0k in · 100 out');
});
