// The chat view's sessions list pane: on wide views the session header's button collapses it
// and the choice is remembered across reloads; on narrow views the same button opens it as an
// overlay and never changes the remembered wide-view choice.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

async function layoutStore(t, { wide, saved } = {}) {
    const errors = [];
    const console = new VirtualConsole();
    console.on('jsdomError', error => errors.push(error));
    console.on('error', (...args) => errors.push(args));
    const dom = new JSDOM('<aside class="mu-viewside"></aside>', { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: console });
    const { window } = dom;
    t.after(() => { window.close(); assert.deepEqual(errors, []); });
    await new Promise(r => window.addEventListener('load', r));
    window.matchMedia = query => ({ matches: /width < 840px|max-width/.test(query) ? !wide : false, addEventListener() {}, removeEventListener() {} });
    if (saved) window.localStorage.setItem('mucli-layout', JSON.stringify(saved));
    const stores = new Map();
    window.Alpine = { store(name, value) {
        if (value !== undefined) stores.set(name, value);
        return stores.get(name);
    } };
    window.eval(script('js/app.js'));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    const layout = stores.get('layout');
    layout.init();
    return { layout, window };
}

const collapsedAttr = window => window.document.documentElement.getAttribute('data-viewside');
const saved = window => JSON.parse(window.localStorage.getItem('mucli-layout') || '{}');

test('wide views: the button collapses the sessions list and remembers it', async t => {
    const { layout, window } = await layoutStore(t, { wide: true });
    assert.equal(layout.sessionsShown, true);
    layout.sessionsButton();
    assert.equal(layout.sessionsShown, false);
    assert.equal(collapsedAttr(window), 'collapsed');
    assert.equal(saved(window).sessionsCollapsed, true);
    layout.sessionsButton();
    assert.equal(layout.sessionsShown, true);
    assert.equal(collapsedAttr(window), null);
    assert.equal(saved(window).sessionsCollapsed, false);
});

test('a remembered collapse applies on load', async t => {
    const { layout, window } = await layoutStore(t, { wide: true, saved: { sessionsCollapsed: true } });
    assert.equal(layout.sessionsShown, false);
    assert.equal(collapsedAttr(window), 'collapsed');
});

test('narrow views: the button opens the overlay without touching the wide-view choice', async t => {
    const { layout, window } = await layoutStore(t, { wide: false });
    layout.sessionsButton();
    assert.equal(layout.sessionsShown, true);
    assert.equal(window.document.querySelector('.mu-viewside').hasAttribute('data-open'), true);
    assert.equal(saved(window).sessionsCollapsed, undefined);
    layout.sessionsButton();
    assert.equal(window.document.querySelector('.mu-viewside').hasAttribute('data-open'), false);
});
