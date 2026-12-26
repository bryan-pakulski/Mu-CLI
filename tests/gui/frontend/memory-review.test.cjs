// Memory Center review: the store loads flagged model memories and archives them by
// reason or id through the review endpoints, then refreshes the ledger.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

const FLAGGED = [
    { memory: { id: 'm1', statement: 'round-3 SHIPPED NEXT: ship', kind: 'finding' }, reasons: ['progress_log'] },
    { memory: { id: 'm2', statement: 'x'.repeat(700), kind: 'finding' }, reasons: ['oversized', 'stale'] },
];

async function memoryStore(t) {
    const errors = [];
    const vc = new VirtualConsole();
    vc.on('jsdomError', e => errors.push(e));
    vc.on('error', (...a) => errors.push(a));
    const dom = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc });
    const { window } = dom;
    t.after(() => { window.close(); assert.deepEqual(errors, []); });
    await new Promise(r => window.addEventListener('load', r));
    const calls = [];
    let flagged = FLAGGED.slice();
    window.fetch = async (url, opts = {}) => {
        const body = opts.body ? JSON.parse(opts.body) : undefined;
        calls.push({ url, method: opts.method || 'GET', body });
        if (url === '/api/csrf') return { ok: true, json: async () => ({ token: 'tok' }) };
        if (url.startsWith('/api/v1/memory-review/archive')) {
            const gone = body.ids && body.ids.length ? body.ids
                : flagged.filter(r => body.reason === 'all' || r.reasons.includes(body.reason)).map(r => r.memory.id);
            flagged = flagged.filter(r => !gone.includes(r.memory.id));
            return { ok: true, json: async () => ({ ok: true, archived: gone }) };
        }
        if (url.startsWith('/api/v1/memory-review')) {
            const counts = {};
            for (const r of flagged) for (const k of r.reasons) counts[k] = (counts[k] || 0) + 1;
            return { ok: true, json: async () => ({ items: flagged, counts }) };
        }
        return { ok: true, json: async () => ({ memories: [], stats: {} }) };
    };
    const stores = new Map();
    window.Alpine = { store(name, value) {
        if (value !== undefined) stores.set(name, value);
        return stores.get(name);
    } };
    for (const name of ['app.js', 'web_shell.js', 'history_hydration.js']) window.eval(script(`js/${name}`));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    return { memory: stores.get('memory'), calls };
}

test('review opens with the flagged memories and their reason counts', async t => {
    const { memory } = await memoryStore(t);
    await memory.toggleReview();
    assert.equal(memory.review.open, true);
    assert.deepEqual(memory.review.items.map(r => r.memory.id), ['m1', 'm2']);
    assert.deepEqual(memory.review.counts, { progress_log: 1, oversized: 1, stale: 1 });
});

test('archiving by reason and by id posts to the review endpoint and refreshes', async t => {
    const { memory, calls } = await memoryStore(t);
    await memory.toggleReview();
    await memory.archiveReviewed('progress_log');
    let post = calls.filter(c => c.method === 'POST' && c.url.startsWith('/api/v1/memory-review/archive')).pop();
    assert.equal(post.body.reason, 'progress_log');
    assert.deepEqual(memory.review.items.map(r => r.memory.id), ['m2']);
    assert.ok(calls.some(c => c.url.startsWith('/api/v1/memories?')), 'ledger reloaded');

    await memory.archiveReviewed(['m2']);
    post = calls.filter(c => c.method === 'POST' && c.url.startsWith('/api/v1/memory-review/archive')).pop();
    assert.deepEqual(post.body.ids, ['m2']);
    assert.deepEqual(memory.review.items, []);
    assert.equal(memory.review.error, '');
});
