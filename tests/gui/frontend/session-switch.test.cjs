// Switching sessions is immediate and cheap: the chosen session is on screen before the server
// answers, its transcript is fetched once (not once per layer that wants it fresh), a transcript
// the server reports unchanged stays rendered as it is, a refused switch goes back, and a
// session list requested before the switch cannot pull focus back to the old session.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

const HISTORY = {
    alpha: [
        { index: 0, role: 'user', parts: [{ type: 'text', text: 'Alpha question' }] },
        { index: 1, role: 'assistant', parts: [{ type: 'text', text: 'Alpha answer' }] },
    ],
    beta: [
        { index: 0, role: 'user', parts: [{ type: 'text', text: 'Beta question' }] },
        { index: 1, role: 'assistant', parts: [{ type: 'text', text: 'Beta answer' }] },
    ],
};

async function harness(t) {
    const errors = [];
    const console = new VirtualConsole();
    console.on('jsdomError', error => errors.push(error));
    console.on('error', (...args) => errors.push(args));
    const dom = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: console });
    const { window } = dom;
    t.after(() => { window.close(); assert.deepEqual(errors, []); });
    await new Promise(r => window.addEventListener('load', r));
    const stores = new Map();
    window.Alpine = { store(name, value) {
        if (value !== undefined) stores.set(name, value);
        return stores.get(name);
    } };
    const server = { current: 'alpha', focusOk: true, requests: [], gates: {} };
    // A gate holds one endpoint's response until the test releases it.
    server.hold = path => { let open; const gate = new Promise(r => { open = r; }); server.gates[path] = gate; return () => { delete server.gates[path]; open(); }; };
    window.fetch = async (url, options = {}) => {
        const u = new window.URL(url, window.location.href);
        const method = (options.method || 'GET').toUpperCase();
        server.requests.push(`${method} ${u.pathname}${u.searchParams.get('session_name') ? '?' + u.searchParams.get('session_name') : ''}`);
        const snapshot = server.current;
        if (server.gates[u.pathname]) await server.gates[u.pathname];
        if (u.pathname === '/api/sessions/current/history') {
            const name = u.searchParams.get('session_name');
            const turns = HISTORY[name] || [];
            return { ok: true, json: async () => ({ name, turns, start_index: 0, window_end: turns.length, total_turns: turns.length }) };
        }
        if (u.pathname === '/api/sessions') {
            return { ok: true, json: async () => ({ current: snapshot, loaded: ['alpha', 'beta'], busy: [], sessions: [{ name: 'alpha' }, { name: 'beta' }] }) };
        }
        if (method === 'POST' && u.pathname.endsWith('/focus')) {
            if (!server.focusOk) return { ok: false, status: 404, json: async () => ({ detail: 'not loaded' }) };
            server.current = decodeURIComponent(u.pathname.split('/')[3]);
            return { ok: true, json: async () => ({ ok: true }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
    };
    for (const name of ['app.js', 'web_shell.js', 'history_hydration.js']) window.eval(script(`js/${name}`));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    const sessions = stores.get('sessions');
    const chat = stores.get('chat');
    // Every store the switch refreshes exists in the page; here only their load matters.
    for (const name of ['mode', 'workPlan', 'yolo', 'planMode', 'threads', 'context']) {
        const store = stores.get(name) || {};
        store.load = async () => {}; store.reset = () => {}; store.prime = () => {};
        stores.set(name, store);
    }
    const inspector = stores.get('inspector') || {};
    inspector.loadCurrentProvider = async () => {};
    stores.set('inspector', inspector);
    stores.get('toast').show = () => {};
    await sessions.load();
    await settle();
    server.requests.length = 0;
    return { window, sessions, chat, server };
}

const settle = () => new Promise(r => setTimeout(r, 30));
const historyRequests = (server, name) => server.requests.filter(r => r === `GET /api/sessions/current/history?${name}`).length;
const texts = slot => Array.from(slot.turns).filter(t => t.role === 'assistant').map(t => String(t.text));

test('the chosen session is on screen before the server answers', async t => {
    const { sessions, chat, server } = await harness(t);
    assert.equal(chat.currentName, 'alpha');
    const release = server.hold('/api/sessions/beta/focus');
    const switching = sessions.switchTo('beta');
    await settle();
    assert.equal(chat.currentName, 'beta');
    assert.equal(sessions.current, 'beta');
    assert.deepEqual(texts(chat._slot('beta')), ['Beta answer']);
    release();
    await switching;
    assert.equal(chat.currentName, 'beta');
});

test('a switch fetches the transcript once', async t => {
    const { sessions, server } = await harness(t);
    await sessions.switchTo('beta');
    await settle();
    assert.equal(historyRequests(server, 'beta'), 1);
});

test('switching back to an unchanged session keeps its rendered transcript', async t => {
    const { sessions, chat } = await harness(t);
    await sessions.switchTo('beta');
    await settle();
    const rendered = Array.from(chat._slot('alpha').turns);
    assert.ok(rendered.length > 0);
    await sessions.switchTo('alpha');
    await settle();
    const after = Array.from(chat._slot('alpha').turns);
    assert.equal(after.length, rendered.length);
    after.forEach((turn, i) => assert.equal(turn, rendered[i]));
});

test('a changed transcript is rendered again when switching back', async t => {
    const { sessions, chat } = await harness(t);
    await sessions.switchTo('beta');
    await settle();
    HISTORY.alpha.push({ index: 2, role: 'user', parts: [{ type: 'text', text: 'More' }] },
        { index: 3, role: 'assistant', parts: [{ type: 'text', text: 'Alpha follow-up' }] });
    t.after(() => { HISTORY.alpha.length = 2; });
    await sessions.switchTo('alpha');
    await settle();
    assert.deepEqual(texts(chat._slot('alpha')), ['Alpha answer', 'Alpha follow-up']);
});

test('a refused switch returns to the session that was open', async t => {
    const { sessions, chat, server } = await harness(t);
    server.focusOk = false;
    await sessions.switchTo('beta');
    await settle();
    assert.equal(sessions.current, 'alpha');
    assert.equal(chat.currentName, 'alpha');
});

test('a session list requested before the switch does not pull focus back', async t => {
    const { sessions, chat, server } = await harness(t);
    const release = server.hold('/api/sessions');
    const stale = sessions.load();          // asked while alpha was still current
    await settle();
    await sessions.switchTo('beta');
    release();
    await stale;
    await settle();
    assert.equal(sessions.current, 'beta');
    assert.equal(chat.currentName, 'beta');
});
