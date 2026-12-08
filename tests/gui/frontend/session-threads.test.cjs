// Threads are not sessions of their own in the sidebar: each nests beneath the session it was
// started from (the server's thread_parent), the filter keeps a matching thread with its
// parent, and a family collapses: collapsed by default except the one holding the open
// thread, the person's choice wins and persists, and a collapsed count shows hidden activity.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

async function sessionsStore(t, list) {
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
    for (const name of ['app.js', 'web_shell.js', 'history_hydration.js']) window.eval(script(`js/${name}`));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    const sessions = stores.get('sessions');
    sessions.list = list;
    return { sessions, threads: stores.get('threads'), chat: stores.get('chat'), prompts: stores.get('prompts'), window };
}

const LIST = [
    { name: 'alpha', thread_parent: '' },
    { name: 'docs', thread_parent: 'parent', thread_title: 'Write docs', thread_created_at: 20 },
    { name: 'parent', thread_parent: '' },
    { name: 'parser-fix', thread_parent: 'parent', thread_title: 'Fix parser', thread_created_at: 10 },
];

test('threads list beneath their parent session, oldest first, never as top-level rows', async t => {
    const { sessions } = await sessionsStore(t, LIST);
    assert.deepEqual(Array.from(sessions.tree.map(s => s.name)), ['alpha', 'parent']);
    assert.deepEqual(Array.from(sessions.rows().map(s => s.name)), ['alpha', 'parent', 'parser-fix', 'docs']);
});

test('filtering by a thread title keeps that thread under its parent', async t => {
    const { sessions } = await sessionsStore(t, LIST);
    assert.deepEqual(Array.from(sessions.rows('docs').map(s => s.name)), ['parent', 'docs']);
    assert.deepEqual(Array.from(sessions.rows('parent').map(s => s.name)), ['parent', 'parser-fix', 'docs']);
    assert.deepEqual(Array.from(sessions.rows('nothing').map(s => s.name)), []);
});

test('a thread whose parent is not listed shows as a session', async t => {
    const { sessions } = await sessionsStore(t, [{ name: 'orphan', thread_parent: 'gone', thread_title: 'Orphan' }]);
    assert.deepEqual(Array.from(sessions.rows().map(s => s.name)), ['orphan']);
});

test('a thread row shows its unread peer messages from the current group roster', async t => {
    const { threads } = await sessionsStore(t, LIST);
    threads.roster = [{ session_name: 'docs', unread_count: 3 }];
    assert.equal(threads.unread('docs'), 3);
    assert.equal(threads.unread('alpha'), 0);
});

test('families start collapsed except the one holding the open thread', async t => {
    const { sessions, chat } = await sessionsStore(t, LIST);
    const family = () => sessions.families().find(f => f.name === 'parent');
    chat.currentName = 'alpha';
    assert.equal(sessions.isExpanded(family()), false);
    chat.currentName = 'docs';
    assert.equal(sessions.isExpanded(family()), true);
    // A filter opens every matching family.
    chat.currentName = 'alpha';
    assert.equal(sessions.isExpanded(family(), 'fix'), true);
});

test('the person\'s choice wins, persists, and opening a hidden thread re-opens its family', async t => {
    const { sessions, chat, window } = await sessionsStore(t, LIST);
    const family = () => sessions.families().find(f => f.name === 'parent');
    chat.currentName = 'docs';
    sessions.toggleFamily(family());
    assert.equal(sessions.isExpanded(family()), false);
    assert.deepEqual(JSON.parse(window.localStorage.getItem('mucli-sessions-expanded')), { parent: false });
    sessions.toggleFamily(family());
    assert.equal(sessions.isExpanded(family()), true);
    sessions.setExpanded('parent', false);
    // The switch shows the session at once and loads its transcript while the server is asked
    // to follow; here the server refuses the focus.
    window.fetch = async url => (String(url).includes('/focus')
        ? { ok: false, json: async () => ({}) }
        : { ok: true, json: async () => ({ name: 'parser-fix', turns: [], start_index: 0, window_end: 0, total_turns: 0 }) });
    sessions.loaded = ['parser-fix'];
    await sessions.switchTo('parser-fix');
    assert.equal(sessions.expanded.parent, true);
});

test('a collapsed family\'s count shows when a hidden thread runs or needs you', async t => {
    const { sessions, prompts } = await sessionsStore(t, LIST);
    const family = () => sessions.families().find(f => f.name === 'parent');
    assert.equal(sessions.familyTone(family()), null);
    sessions.busy = ['docs'];
    assert.equal(sessions.familyTone(family()), 'running');
    prompts.queue = [{ id: 'p', session_name: 'parser-fix' }];
    assert.equal(sessions.familyTone(family()), 'attention');
});

// The sidebar splits into loaded families first, then the rest; a family counts as loaded when
// its session or any thread is in memory. Each group folds away, open by default, the choice is
// remembered, and a filter opens both.
test('groups loaded families above unloaded ones, each group collapsible', async t => {
    const { sessions, window } = await sessionsStore(t, [
        { name: 'alpha', thread_parent: '', is_loaded: false },
        { name: 'parent', thread_parent: '', is_loaded: false },
        { name: 'docs', thread_parent: 'parent', thread_title: 'Write docs', thread_created_at: 20, is_loaded: true },
        { name: 'zeta', thread_parent: '', is_loaded: true },
    ]);
    sessions.loaded = ['docs', 'zeta'];
    // Arrays built inside the jsdom window are a different realm: copy before deepEqual.
    const names = list => Array.from(list, x => x);
    const groups = sessions.groups();
    assert.deepEqual(names(groups.map(g => g.key)), ['loaded', 'unloaded']);
    assert.deepEqual(names(groups[0].families.map(f => f.name)).sort(), ['parent', 'zeta']);
    assert.deepEqual(names(groups[1].families.map(f => f.name)), ['alpha']);
    // Flat order follows the groups: loaded families (with threads) come first.
    assert.equal(sessions.rows().at(-1).name, 'alpha');

    assert.equal(sessions.isGroupOpen('unloaded'), true);
    sessions.toggleGroup('unloaded');
    assert.equal(sessions.isGroupOpen('unloaded'), false);
    assert.equal(JSON.parse(window.localStorage.getItem('mucli-sessions-groups')).unloaded, false);
    // A filter opens every group so matches show.
    assert.equal(sessions.isGroupOpen('unloaded', 'alp'), true);

    // An empty group is omitted.
    sessions.loaded = [];
    sessions.list = sessions.list.map(s => ({ ...s, is_loaded: false }));
    assert.deepEqual(names(sessions.groups().map(g => g.key)), ['unloaded']);
});

test('session and thread rows say how long ago they were last active', async t => {
    const now = Date.now() / 1000;
    const { sessions } = await sessionsStore(t, [
        { name: 'fresh', thread_parent: '', modified_unix: now - 20 },
        { name: 'old', thread_parent: '', modified_unix: now - 3 * 86400 },
        { name: 'older-thread', thread_parent: 'old', thread_title: 'Idea', modified_unix: now - 16 * 86400 },
        { name: 'never', thread_parent: '' },
    ]);
    const when = Object.fromEntries(sessions.rows().map(s => [s.name, sessions.when(s)]));
    assert.deepEqual({ ...when }, { fresh: 'just now', old: '3d ago', 'older-thread': '2w ago', never: '' });
    const at = n => sessions.relativeTime(now - n, now);
    assert.deepEqual([at(300), at(3 * 3600), at(90 * 86400), at(400 * 86400)], ['5m ago', '3h ago', '3mo ago', '1y ago']);
});

test('archived sessions move to an Archive group with their threads', async t => {
    const { sessions } = await sessionsStore(t, [
        { name: 'live', thread_parent: '' },
        { name: 'live-old-thread', thread_parent: 'live', thread_title: 'Old idea', thread_created_at: 5, archived_at: 100 },
        { name: 'live-thread', thread_parent: 'live', thread_title: 'Current', thread_created_at: 6 },
        { name: 'done', thread_parent: '', archived_at: 200 },
        { name: 'done-thread', thread_parent: 'done', thread_title: 'Monitor', thread_created_at: 7, archived_at: 200 },
    ]);
    const byId = Object.fromEntries(Array.from(sessions.groups(), grp => [grp['key'], grp]));
    assert.deepEqual(Object.keys(byId), ['unloaded', 'archived']);
    assert.equal(byId.archived.label, 'Archive');

    // The active session keeps only its active thread.
    const active = byId.unloaded.families;
    assert.deepEqual(Array.from(active, f => f.name), ['live']);
    assert.deepEqual(Array.from(active[0].threads, x => x.name), ['live-thread']);

    // Archive keeps the hierarchy: the archived session with its thread, and the thread
    // archived on its own under its (still active) session's name.
    const archived = byId.archived.families;
    assert.deepEqual(Array.from(archived, f => f.name).sort(), ['done', 'live']);
    const done = archived.find(f => f.name === 'done');
    assert.deepEqual(Array.from(done.threads, x => x.name), ['done-thread']);
    const holder = archived.find(f => f.name === 'live');
    assert.equal(holder.archive_holder, true);
    assert.deepEqual(Array.from(holder.threads, x => x.name), ['live-old-thread']);
});
