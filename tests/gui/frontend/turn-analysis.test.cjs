// Run after npm ci in mobile/android:
// NODE_PATH=mobile/android/node_modules node --test tests/gui/frontend/*.test.cjs
// Context map → Turns (turn_analysis.js MuTurnChart): one focusable mark per turn with its model,
// context and cost; turns without context tracking show as missing, not 0%; insights, legend and
// an exact table are rendered; selecting a turn shows its details.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');
const root = resolve(__dirname, '../../..');

function page() {
    const dom = new JSDOM('<!doctype html><div id="c"></div>', { runScripts: 'outside-only', url: 'http://127.0.0.1/' });
    dom.window.eval(readFileSync(resolve(root, 'mu/gui/static/js/turn_analysis.js'), 'utf8'));
    return dom.window;
}

const data = {
    turns: [
        { n: 1, model: null, models: {}, cost: 0.01, input: 10, output: 5, tool_calls: 0, context_pct: null, context_tokens: null, context_limit: null, preview: 'old <turn>' },
        { n: 2, model: 'gpt-x', models: { 'gpt-x': 2 }, cost: 0.2, input: 100, output: 20, tool_calls: 3, context_pct: 42, context_tokens: 42000, context_limit: 100000, preview: 'second' },
        { n: 3, model: 'claude-y', models: { 'claude-y': 1 }, cost: 0.05, input: 50, output: 10, tool_calls: 0, context_pct: 85, context_tokens: 85000, context_limit: 100000, preview: 'third' },
    ],
    models: [
        { model: 'gpt-x', turns: 1, cost: 0.2, avg_cost: 0.2, avg_context_pct: 42 },
        { model: 'claude-y', turns: 1, cost: 0.05, avg_cost: 0.05, avg_context_pct: 85 },
    ],
    insights: [{ kind: 'costliest_turn', text: 'Turn 2 was the most expensive' }],
    totals: { turns: 3, all_turns: 3, cost: 0.26, input: 160, output: 35 },
};

test('one labelled, focusable mark per turn; missing context stays missing', () => {
    const w = page();
    const el = w.document.getElementById('c');
    w.MuTurnChart.render(el, data);
    const marks = el.querySelectorAll('.turn-chart__turn');
    assert.equal(marks.length, 3);
    marks.forEach(m => assert.equal(m.getAttribute('tabindex'), '0'));
    assert.match(marks[0].getAttribute('aria-label'), /context not recorded/);
    assert.equal(marks[0].querySelectorAll('.turn-chart__missing').length, 1);
    assert.match(marks[2].getAttribute('aria-label'), /claude-y.*85% context \(85\.0k of 100\.0k\)/);
});

test('insights, per-model legend and an exact table are shown; text is escaped', () => {
    const w = page();
    const el = w.document.getElementById('c');
    w.MuTurnChart.render(el, data);
    assert.match(el.querySelector('.turn-chart__insights').textContent, /Turn 2 was the most expensive/);
    const keys = [...el.querySelectorAll('.turn-chart__model')].map(n => n.textContent);
    assert.deepEqual(keys, ['gpt-x', 'claude-y']);
    const rows = el.querySelectorAll('.turn-chart__table tbody tr');
    assert.equal(rows.length, 3);
    assert.match(rows[2].textContent, /old <turn>/);
    assert.equal(el.querySelector('.turn-chart__table script, .turn-chart__table turn'), null);
});

test('selecting a turn shows its details; the latest is shown first', () => {
    const w = page();
    const el = w.document.getElementById('c');
    w.MuTurnChart.render(el, data);
    const detail = el.querySelector('.turn-chart__detail');
    assert.match(detail.textContent, /^Turn 3/);
    el.querySelectorAll('.turn-chart__turn')[1].dispatchEvent(new w.Event('focusin', { bubbles: true }));
    assert.match(detail.textContent, /^Turn 2 · gpt-x/);
});

test('no turns yet shows a plain empty state', () => {
    const w = page();
    const el = w.document.getElementById('c');
    w.MuTurnChart.render(el, { turns: [], models: [], insights: [], totals: {} });
    assert.match(el.textContent, /No finished turns yet/);
});

test('tokens in and out get their own panels, details and table columns', () => {
    const w = page();
    const el = w.document.getElementById('c');
    w.MuTurnChart.render(el, data);
    const panels = [...el.querySelectorAll('.turn-chart__panel')].map(n => n.textContent);
    assert.deepEqual(panels, ['Peak context', 'Cost', 'Tokens in', 'Tokens out']);
    // Each turn draws one bar per panel it has a value for: turn 2 has context, cost, in and out.
    assert.equal(el.querySelectorAll('.turn-chart__turn')[1].querySelectorAll('rect:not(.turn-chart__hit)').length, 4);
    assert.match(el.querySelectorAll('.turn-chart__turn')[1].getAttribute('aria-label'), /100 in · 20 out/);
    const heads = [...el.querySelectorAll('.turn-chart__table th')].map(n => n.textContent);
    assert.ok(heads.includes('In') && heads.includes('Out'));
    assert.match(el.querySelectorAll('.turn-chart__table tbody tr')[1].textContent, /100.*20/);
});
