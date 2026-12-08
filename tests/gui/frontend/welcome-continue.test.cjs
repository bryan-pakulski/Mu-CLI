// The welcome page's Continue list shows sessions the way the sidebar does: each thread sits
// beneath the session it was started from, and every row says how long ago it was active.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const read = name => readFileSync(resolve(root, name), 'utf8');

async function welcome(t, sessions) {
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
    window.eval(read('mu/gui/static/js/app.js'));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    // The page's own component script, as the browser runs it.
    const page = read('mu/gui/templates/fragments/welcome.html');
    const body = page.slice(page.indexOf('<script>') + '<script>'.length, page.indexOf('</script>'));
    window.eval(`${body}\nwindow.welcomeView = welcomeView;`);
    const view = window.welcomeView();
    view.sessions = sessions;
    return view;
}

test('Continue lists threads beneath their session with how long ago each was active', async t => {
    const now = Date.now() / 1000;
    const view = await welcome(t, [
        { name: 'fishfinder', session_type: 'workspace', modified_unix: now - 3 * 86400 },
        { name: 'fishfinder-monitor', thread_parent: 'fishfinder', thread_title: 'monitor', thread_created_at: 2, modified_unix: now - 300 },
        { name: 'rsq-cloud', session_type: 'container', modified_unix: now - 15 * 86400 },
        { name: 'fishfinder-images', thread_parent: 'fishfinder', thread_title: 'images', thread_created_at: 1, modified_unix: now - 3600 },
        { name: 'stray', thread_parent: 'gone', thread_title: 'orphan', modified_unix: now - 10 },
    ]);

    const families = view.sessionFamilies();
    assert.deepEqual(Array.from(families, f => f.name), ['fishfinder', 'rsq-cloud', 'stray']);
    assert.deepEqual(Array.from(families[0].threads, x => x.thread_title), ['images', 'monitor']);
    assert.equal(families[1].threads.length, 0);
    // A thread whose session is gone still shows, as its own entry.
    assert.equal(families[2].threads.length, 0);

    assert.equal(view.sessionMeta(families[0]), 'workspace · 2 threads · 3d ago');
    assert.equal(view.sessionMeta(families[1]), 'container · 2w ago');
    assert.deepEqual(Array.from(families[0].threads, x => view.sessionWhen(x)), ['1h ago', '5m ago']);
});

test('a session ranks by its most active member, so a busy thread lifts its session', async t => {
    const view = await welcome(t, [
        { name: 'idle-a' },
        { name: 'quiet' },
        { name: 'quiet-worker', thread_parent: 'quiet', is_busy: true },
        { name: 'open', is_current: true },
    ]);
    assert.deepEqual(Array.from(view.sessionFamilies(), f => f.name), ['open', 'quiet', 'idle-a']);
});
