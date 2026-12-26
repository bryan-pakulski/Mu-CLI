// Person-made session groups in the sidebar: folders nest and hold sessions (threads go with
// their session), every row has one "…" menu instead of overlapping icons, and sessions and
// groups move by drag and drop or from the menu.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

const FOLDERS = [
    { id: 'g1', name: 'rsq-cloud', parent: null },
    { id: 'g2', name: 'infra', parent: 'g1' },
];
const LIST = [
    { name: 'alpha', thread_parent: '' },
    { name: 'beta', thread_parent: '' },
    { name: 'deploy', thread_parent: 'alpha', thread_title: 'Deploy', thread_created_at: 5 },
    { name: 'loose', thread_parent: '' },
];

async function sidebar(t) {
    const errors = [];
    const console = new VirtualConsole();
    console.on('jsdomError', error => errors.push(error));
    console.on('error', (...args) => errors.push(args));
    const dom = new JSDOM('', { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: console });
    const { window } = dom;
    t.after(() => { window.close(); assert.deepEqual(errors, []); });
    await new Promise(r => window.addEventListener('load', r));
    const calls = [];
    window.fetch = async (url, opts = {}) => {
        calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined,
                     csrf: (opts.headers || {})['x-mucli-csrf'] });
        if (url === '/api/csrf') return { ok: true, json: async () => ({ token: 'tok' }) };
        return { ok: true, json: async () => ({ groups: FOLDERS, members: { alpha: 'g2', beta: 'g1' } }) };
    };
    const stores = new Map();
    window.Alpine = { store(name, value) {
        if (value !== undefined) stores.set(name, value);
        return stores.get(name);
    } };
    for (const name of ['app.js', 'web_shell.js', 'history_hydration.js']) window.eval(script(`js/${name}`));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    const sessions = stores.get('sessions');
    sessions.list = LIST;
    sessions.folders = FOLDERS;
    sessions.members = { alpha: 'g2', beta: 'g1' };
    stores.get('chat').currentName = 'loose';
    return { sessions, calls, writes: () => calls.filter(c => c.method !== 'GET') };
}

const shape = rows => Array.from(rows).map(r => `${'  '.repeat(r.depth)}${r.kind === 'folder' ? r.folder.name + '/' : r.family.name}`);

test('groups nest, list their sessions with threads, and keep them out of Loaded/Not loaded', async t => {
    const { sessions } = await sidebar(t);
    assert.deepEqual(shape(sessions.folderRows()), ['rsq-cloud/', '  infra/', '    alpha', '  beta']);
    assert.equal(sessions.folderRows()[0].total, undefined);  // no counter on group rows
    const loose = Array.from(sessions.groups()).flatMap(g => g.families).map(f => f.name);
    assert.deepEqual(loose, ['loose']);
    // The flat order still includes grouped sessions and their threads (keyboard navigation).
    assert.deepEqual(Array.from(sessions.rows()).map(s => s.name), ['alpha', 'deploy', 'beta', 'loose']);
});

test('a closed group hides what is inside it; a filter opens only groups with a match', async t => {
    const { sessions } = await sidebar(t);
    sessions.toggleFolder('g1');
    assert.deepEqual(shape(sessions.folderRows()), ['rsq-cloud/']);
    assert.deepEqual(shape(sessions.folderRows('deploy')), ['rsq-cloud/', '  infra/', '    alpha']);
    assert.deepEqual(shape(sessions.folderRows('beta')), ['rsq-cloud/', '  beta']);
});

test('the "…" menu holds every session action, including moving between nested groups', async t => {
    const { sessions } = await sidebar(t);
    sessions.openMenu({ currentTarget: null }, 'session', { name: 'alpha' });
    const items = sessions.menuItems();
    const acts = items.filter(i => i.act).map(i => i.act);
    for (const act of ['new-thread', 'move', 'new-group', 'ungroup', 'archive', 'delete']) assert.ok(acts.includes(act), act);
    const moves = Array.from(items).filter(i => i.act === 'move').map(i => [i.label, i.depth, !!i.checked]);
    assert.deepEqual(moves, [['rsq-cloud', 0, false], ['infra', 1, true]]);

    // The open session can't be archived or deleted from its own menu.
    sessions.openMenu({ currentTarget: null }, 'session', { name: 'loose' });
    const current = sessions.menuItems();
    assert.ok(current.find(i => i.act === 'delete').disabled);
    assert.ok(!current.some(i => i.act === 'ungroup'));

    sessions.openMenu({ currentTarget: null }, 'group', { id: 'g2' });
    assert.deepEqual(Array.from(sessions.menuItems()).filter(i => i.act).map(i => i.act), ['new-sub', 'rename', 'to-top', 'delete-group']);
});

test('choosing a group in the menu moves the session there with a CSRF token', async t => {
    const { sessions, writes } = await sidebar(t);
    sessions.openMenu({ currentTarget: null }, 'session', { name: 'beta' });
    await sessions.runMenu({ act: 'move', group: 'g2' });
    assert.deepEqual(writes(), [{ url: '/api/session-groups/members', method: 'PUT',
                                  body: { sessions: ['beta'], group: 'g2' }, csrf: 'tok' }]);
    assert.equal(sessions.menu.open, false);
});

test('drag and drop moves sessions and groups, never a group into itself', async t => {
    const { sessions, writes } = await sidebar(t);
    const ev = { preventDefault() {}, dataTransfer: null };

    sessions.dragStart(ev, 'session', 'alpha');
    assert.equal(sessions.canDrop('g2'), false);  // already there
    assert.equal(sessions.canDrop(null), true);   // out of every group
    await sessions.drop(ev, 'g1');

    sessions.dragStart(ev, 'group', 'g1');
    assert.equal(sessions.canDrop('g1'), false);
    assert.equal(sessions.canDrop('g2'), false);  // its own sub-group
    sessions.dragEnd();

    sessions.dragStart(ev, 'group', 'g2');
    await sessions.drop(ev, null);                // to the top level

    assert.deepEqual(writes().map(c => [c.method, c.url, c.body]), [
        ['PUT', '/api/session-groups/members', { sessions: ['alpha'], group: 'g1' }],
        ['PATCH', '/api/session-groups/g2', { parent: null }],
    ]);
});

test('a session dragged onto another lands beside it: order saved, and it joins that group', async t => {
    const { sessions, writes } = await sidebar(t);
    const row = { getBoundingClientRect: () => ({ top: 0, height: 20 }) };
    const ev = { preventDefault() {}, stopPropagation() {}, dataTransfer: null, currentTarget: row, clientY: 2 };
    sessions.dragStart(ev, 'session', 'loose');
    await sessions.rowDrop(ev, 'session', 'alpha');
    const [order, move] = writes();
    assert.equal(order.url, '/api/session-groups/order');
    const names = order.body.sessions;
    assert.ok(names.indexOf('loose') === names.indexOf('alpha') - 1, names.join(','));
    assert.deepEqual([move.url, move.body], ['/api/session-groups/members', { sessions: ['loose'], group: 'g2' }]);
    assert.deepEqual(sessions.inListOrder([{ name: 'alpha' }, { name: 'loose' }, { name: 'new' }]).map(s => s.name),
                     ['new', ...names.filter(n => n === 'loose' || n === 'alpha')]);
});
