// A tab that loses its live stream catches up without a page reload (static/js/app.js bootSSE):
// it reconnects with the last event id it saw, so the server replays what it missed; when the
// replay can't be complete (hello resume "partial", or a "resync" event) or there is no cursor,
// it reloads the running turn from history at once instead of waiting for the turn to end.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');
const tick = (ms = 0) => new Promise(done => setTimeout(done, ms));

async function harness(t) {
    const dom = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    t.after(() => window.close());
    await new Promise(r => window.addEventListener('load', r));
    const stores = new Map();
    window.Alpine = { store(name, value) {
        if (value !== undefined) stores.set(name, value);
        return stores.get(name);
    } };
    const turns = [
        { index: 0, role: 'user', parts: [{ type: 'text', text: 'Profile the pool' }] },
        { index: 1, role: 'assistant', parts: [{ type: 'tool_call', name: 'bash', args: { command: 'run step 1' } }] },
    ];
    const historyRequests = [];
    window.fetch = async url => {
        const u = new window.URL(url, window.location.href);
        if (u.pathname === '/api/sessions/current/history') {
            historyRequests.push(u.searchParams.get('session_name'));
            return { ok: true, status: 200, json: async () => ({ name: 'mailroom', turns, start_index: 0, window_end: turns.length, total_turns: turns.length }) };
        }
        // The server lists the running turn as busy (sessions.load reconciles with it on reconnect).
        if (u.pathname === '/api/sessions') return { ok: true, status: 200, json: async () => ({ sessions: [], current: 'mailroom', busy: ['mailroom'] }) };
        return { ok: true, status: 200, json: async () => ({}) };
    };
    const sources = [];
    class FakeEventSource {
        constructor(url) { this.url = new window.URL(url, window.location.href); this.readyState = 0; this.listeners = {}; sources.push(this); }
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
        dispatchEvent(ev) { if (ev.type === 'error' && this.onerror) this.onerror(ev); }
        close() { this.readyState = 2; }
        open() { this.readyState = 1; this.onopen && this.onopen({}); }
        send(data, id) { this.onmessage && this.onmessage({ data: JSON.stringify(data), lastEventId: id || '' }); }
        fail() { this.onerror && this.onerror({}); }
    }
    window.EventSource = FakeEventSource;
    for (const name of ['app.js', 'web_shell.js', 'history_hydration.js']) window.eval(script(`js/${name}`));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    const chat = stores.get('chat');
    chat.currentName = 'mailroom';
    window.bootSSE();
    return { window, chat, sources, historyRequests, turns };
}

// The reconnect backoff doubles per failure (0.5-1 s, then 1-2 s): wait for the new stream.
async function reconnect(sources) {
    const before = sources.length;
    sources.at(-1).fail();
    for (let waited = 0; sources.length === before && waited < 4500; waited += 50) await tick(50);
    assert.equal(sources.length, before + 1, 'the tab reconnected');
    return sources.at(-1);
}

test('a reconnect resumes from the last event the tab saw', async t => {
    const { sources } = await harness(t);
    const first = sources[0];
    assert.equal(first.url.searchParams.get('session'), 'mailroom');
    assert.equal(first.url.searchParams.get('last_event_id'), null, 'the first connection has no cursor');
    first.open();
    first.send({ kind: 'tool_call', tool_name: 'bash', tool_args: {}, session_name: 'mailroom' }, '41');
    const second = await reconnect(sources);
    assert.equal(second.url.searchParams.get('last_event_id'), '41');
    assert.equal(second.url.searchParams.get('session'), 'mailroom');
});

test('a complete replay needs no reload; a partial one reloads the running turn at once', async t => {
    const { sources, chat, historyRequests } = await harness(t);
    sources[0].open();
    sources[0].send({ kind: 'tool_call', tool_name: 'bash', tool_args: {}, session_name: 'mailroom' }, '7');
    chat._slot('mailroom').busy = true;
    const second = await reconnect(sources);
    second.open();
    second.send({ kind: 'hello', busy: ['mailroom'], resume: 'complete' });
    await tick(30);
    assert.equal(historyRequests.length, 0, 'the replay filled the gap');
    const third = await reconnect(sources);
    third.open();
    third.send({ kind: 'hello', busy: ['mailroom'], resume: 'partial' });
    await tick(30);
    assert.deepEqual(historyRequests, ['mailroom'], 'reloaded while the turn still runs');
    assert.equal(chat._slot('mailroom').busy, true);
});

test('a resync event reloads the running turn without a page reload', async t => {
    const { sources, chat, historyRequests } = await harness(t);
    sources[0].open();
    chat._slot('mailroom').busy = true;
    sources[0].send({ kind: 'resync' });
    await tick(30);
    assert.deepEqual(historyRequests, ['mailroom']);
    assert.equal(chat._slot('mailroom').busy, true);
});

test('a reconnect with no cursor reloads mid-turn instead of waiting for the turn to end', async t => {
    const { sources, chat, historyRequests } = await harness(t);
    sources[0].open();                       // no event received yet: nothing to resume from
    chat._slot('mailroom').busy = true;
    const second = await reconnect(sources);
    assert.equal(second.url.searchParams.get('last_event_id'), null);
    second.open();
    await tick(30);
    assert.deepEqual(historyRequests, ['mailroom']);
});

test('while an answer is still streaming, the reload waits for the answer to end', async t => {
    const { sources, chat, historyRequests } = await harness(t);
    sources[0].open();
    const slot = chat._slot('mailroom');
    slot.busy = true;
    sources[0].send({ kind: 'assistant_start', turn_id: 'a1', session_name: 'mailroom' }, '3');
    sources[0].send({ kind: 'resync' });
    await tick(30);
    assert.equal(historyRequests.length, 0, 'streamed text is not saved yet');
    sources[0].send({ kind: 'assistant_end', turn_id: 'a1', session_name: 'mailroom' }, '4');
    await tick(30);
    assert.deepEqual(historyRequests, ['mailroom']);
});
