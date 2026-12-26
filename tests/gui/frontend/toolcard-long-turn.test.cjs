// A long running turn stays cheap: only its newest rows are built, and timers tick in place.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');
const source = readFileSync(resolve(__dirname, '../../../mu/gui/static/js/wash/toolcard.js'), 'utf8');

function harness(t) {
    const { window } = new JSDOM('<div id="host"></div>', { runScripts: 'outside-only' });
    t.after(() => window.close());
    window.eval(source);
    return { window, host: window.document.getElementById('host') };
}

// Alternating kinds, so rows do not fold into groups.
function steps(n) {
    const out = [];
    for (let i = 0; i < n; i += 1) {
        const name = i % 2 ? 'read_file' : 'bash';
        out.push({ id: `c${i}`, kind: 'tool_call', name, args: {}, at: 1000 + i });
        out.push({ id: `r${i}`, kind: 'tool_result', name, rawText: 'ok', at: 1001 + i });
    }
    return out;
}

test('a long turn shows its newest rows and reveals earlier ones on request', t => {
    const { window, host } = harness(t);
    const events = steps(150);
    const render = () => { host.innerHTML = window.renderToolCards(events, { running: true }); };
    const rows = () => host.querySelectorAll('.w-toolcard').length;
    render();
    assert.equal(rows(), 60);
    assert(host.querySelector('[data-tc-toggle="c149"]'));
    assert.equal(host.querySelector('[data-tc-toggle="c0"]'), null);
    for (const expected of [120, 150]) {
        host.querySelector('[data-tc-earlier]').click();
        render();
        assert.equal(rows(), expected);
    }
    assert.equal(host.querySelector('[data-tc-earlier]'), null);
});

test('a running timer advances without rebuilding the list', t => {
    const { window, host } = harness(t);
    const events = [...steps(1), { id: 'live', kind: 'tool_call', name: 'bash', args: {}, at: 5000 }];
    host.innerHTML = window.renderToolCards(events, { running: true, now: 6000 });
    const time = id => host.querySelector(`[data-tc-toggle="${id}"] .w-toolcard__time`);
    const row = time('live');
    const finished = time('c0').textContent;
    window.WashToolCard.tickTimers(host, 14000);
    assert.equal(time('live'), row);
    assert.equal(row.textContent, window.WashToolCard.formatDuration(9000));
    assert.equal(time('c0').textContent, finished);
});
