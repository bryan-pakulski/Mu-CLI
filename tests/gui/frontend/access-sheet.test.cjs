// The session lock opens the Access sheet whether or not the sandbox reports problems,
// and every control in it saves on change.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = resolve(__dirname, '../../..');
const script = name => readFileSync(resolve(root, 'mu/gui/static', name), 'utf8');

const SETTINGS = {
    folders: {}, toolchains: true, bash: true, network: true, ssh: true, docker: true,
    limits: true, unconfined: false, env: [], ro_paths: [], grant_minutes: 15, pci_devices: [],
};

function view(problems) {
    return {
        session: 'demo', settings: { ...SETTINGS }, grants: [],
        folders: ['/work/demo'], toolchains: ['/home/u/.cargo'],
        health: {
            status: problems.length ? 'warning' : 'ok',
            headline: problems.length ? 'Network is off' : 'Sandbox is healthy',
            problems, capabilities: {},
        },
    };
}

async function harness(t, problems) {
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
    const saves = [];
    window.fetch = async (url, options = {}) => {
        const u = new window.URL(url, window.location.href);
        const method = (options.method || 'GET').toUpperCase();
        if (u.pathname === '/api/sessions/demo/access') {
            if (method === 'PUT') {
                const patch = JSON.parse(options.body);
                saves.push(patch);
                const v = view(problems);
                Object.assign(v.settings, patch);
                return { ok: true, status: 200, json: async () => v };
            }
            return { ok: true, status: 200, json: async () => view(problems) };
        }
        if (u.pathname === '/api/csrf') return { ok: true, status: 200, json: async () => ({ token: 't', header: 'X-MuCLI-CSRF' }) };
        if (u.pathname === '/api/sandbox/optins/choices') return { ok: true, status: 200, json: async () => ({ devices: [] }) };
        return { ok: true, status: 200, json: async () => ({}) };
    };
    const opened = [];
    window.WashSheet = { open: spec => { opened.push(spec); window.document.body.append(spec.body); } };
    window.WashToast = { show: () => {} };
    window.eval(script('js/app.js'));
    window.document.dispatchEvent(new window.Event('alpine:init'));
    await Promise.resolve();
    stores.get('chat').currentName = 'demo';
    stores.get('mode').sessionType = 'workspace';
    return { window, sandbox: stores.get('sandbox'), opened, saves };
}

for (const [label, problems] of [
    ['a healthy sandbox', []],
    ['a sandbox with problems', [{ title: 'pasta missing', affects: ['network'], fix: 'Install passt', detail: '' }]],
]) {
    test(`the lock opens the Access sheet for ${label}`, async t => {
        const { window, sandbox, opened } = await harness(t, problems);
        await sandbox.openAccess({ currentTarget: null });
        assert.equal(opened.length, 1);
        assert.equal(opened[0].title, 'Access');
        const form = opened[0].body.querySelector('[data-access-form]');
        for (const name of ['toolchains', 'bash', 'network', 'ssh', 'docker', 'limits']) {
            assert.equal(form.querySelector(`input[name=${name}]`).getAttribute('role'), 'switch', name);
        }
        assert.equal(Boolean(opened[0].body.querySelector('[data-check-again]')), problems.length > 0);
        assert(window.document.body.contains(form));
    });
}

test('turning a switch off saves just that setting', async t => {
    const { window, sandbox, opened, saves } = await harness(t, []);
    await sandbox.openAccess({ currentTarget: null });
    const docker = opened[0].body.querySelector('input[name=docker]');
    docker.checked = false;
    docker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(saves, [{ docker: false }]);
});
