// Interim messages in the web chat: text sent while the model works is queued (not refused),
// shows as waiting until the server delivers it into the turn, then becomes a normal user
// message; a queued message can be cancelled until then.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

async function harness(t, { cancelStatus = 200 } = {}) {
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
    const requests = [];
    window.fetch = async (url, opts = {}) => {
        const u = new window.URL(url, window.location.href);
        const method = opts.method || 'GET';
        requests.push({ method, path: u.pathname, body: opts.body ? JSON.parse(opts.body) : null });
        if (method === 'POST' && u.pathname === '/api/chat/send') {
            return { ok: true, status: 200, json: async () => ({ accepted: true, queued: true, interim: { id: 'im-1', text: 'also check the tests' } }) };
        }
        if (method === 'DELETE' && u.pathname.startsWith('/api/chat/interim/')) {
            return { ok: cancelStatus === 200, status: cancelStatus, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
    };
    for (const name of ['app.js', 'web_shell.js', 'history_hydration.js']) window.eval(script(`js/${name}`));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    const chat = stores.get('chat');
    chat.currentName = 'mailroom';
    const toasts = [];
    const toast = stores.get('toast');
    if (toast) toast.show = (text) => toasts.push(text);
    return { chat, requests, toasts, route: ev => window.eval('routeEvent')(ev) };
}

const userTexts = slot => Array.from(slot.turns).filter(t => t.role === 'user').map(t => String(t.text));

test('text sent while the model works is queued, not refused', async t => {
    const { chat, requests } = await harness(t);
    const slot = chat._slot('mailroom');
    slot.busy = true;
    assert.equal(chat.canSend('also check the tests'), true);
    const sent = await chat.send('also check the tests');
    assert.equal(sent, true);
    assert.deepEqual(requests.map(r => [r.method, r.path]), [['POST', '/api/chat/send']]);
    assert.deepEqual(Array.from(slot.queued.map(q => q.id)), ['im-1']);
    assert.deepEqual(userTexts(slot), []);   // not in the transcript until it reaches the model
    assert.equal(slot.busy, true);           // the running turn is untouched
});

test('a delivered message leaves the queue and joins the transcript once', async t => {
    const { chat, route } = await harness(t);
    const slot = chat._slot('mailroom');
    slot.busy = true;
    await chat.send('also check the tests');
    route({ kind: 'interim_queued', session_name: 'mailroom', item: { id: 'im-1', text: 'also check the tests' } });
    assert.equal(slot.queued.length, 1);     // the echo of our own message is not duplicated
    route({ kind: 'interim_delivered', session_name: 'mailroom', items: [{ id: 'im-1', text: 'also check the tests' }] });
    assert.equal(slot.queued.length, 0);
    assert.deepEqual(userTexts(slot), ['also check the tests']);
});

test('a message queued from another tab shows here too', async t => {
    const { chat, route } = await harness(t);
    const slot = chat._slot('mailroom');
    route({ kind: 'interim_queued', session_name: 'mailroom', item: { id: 'im-9', text: 'from my phone' } });
    assert.deepEqual(Array.from(slot.queued.map(q => q.text)), ['from my phone']);
    route({ kind: 'interim_cancelled', session_name: 'mailroom', id: 'im-9' });
    assert.equal(slot.queued.length, 0);
});

test('cancel removes a waiting message; one already delivered says so', async t => {
    const { chat, requests } = await harness(t);
    const slot = chat._slot('mailroom');
    slot.busy = true;
    await chat.send('also check the tests');
    await chat.cancelQueued('im-1');
    assert.deepEqual(requests.at(-1).method, 'DELETE');
    assert.equal(slot.queued.length, 0);

    const late = await harness(t, { cancelStatus: 404 });
    const lateSlot = late.chat._slot('mailroom');
    lateSlot.busy = true;
    await late.chat.send('also check the tests');
    await late.chat.cancelQueued('im-1');
    assert.equal(lateSlot.queued.length, 0);
    assert.equal(late.toasts.length, 1);
});

test('a follow-up turn for queued messages does not repeat them', async t => {
    const { chat, route } = await harness(t);
    const slot = chat._slot('mailroom');
    route({ kind: 'interim_delivered', session_name: 'mailroom', items: [{ id: 'im-2', text: 'late note' }] });
    route({ kind: 'turn_started', session_name: 'mailroom', text: 'late note', interim_ids: ['im-2'] });
    assert.deepEqual(userTexts(slot), ['late note']);
    assert.equal(slot.busy, true);
});
