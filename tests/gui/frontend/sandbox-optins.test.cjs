// Settings → Sandbox opt-ins: environment variables are one per line, and folders and variable
// names can be picked from what this machine already has instead of typed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.resolve(__dirname, '../../..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

async function sandboxSection(t, { choices, workspaces = {} }) {
    const page = read('mu/gui/templates/settings.html').replace(/\{#[\s\S]*?#\}/g, '');
    const start = page.indexOf('<section class="w-formsection" aria-labelledby="set-sandbox"');
    const section = page.slice(start, page.indexOf('</section>', start) + '</section>'.length);
    const console = new VirtualConsole();
    const errors = [];
    console.on('jsdomError', error => errors.push(error));
    const { window } = new JSDOM(`<!doctype html><body>${section}</body>`, { runScripts: 'outside-only', virtualConsole: console });
    t.after(() => { window.close(); assert.deepEqual(errors, []); });
    const sent = [];
    const reply = body => ({ ok: true, status: 200, json: async () => body });
    window.fetch = async (url, opts = {}) => {
        if (url === '/api/sandbox/optins/choices') return reply(choices);
        if (url === '/api/sandbox/optins' && opts.method === 'PUT') { sent.push(JSON.parse(opts.body)); return reply({ ok: true }); }
        if (url === '/api/sandbox/optins') return reply({ workspaces });
        if (url === '/api/csrf') return reply({ token: 't' });
        return reply({ status: 'ok', capabilities: {}, checks: [], problems: [] });
    };
    window.eval(read('mu/gui/static/js/sandbox_health.js'));
    for (let i = 0; i < 5; i += 1) await new Promise(r => setTimeout(r, 0));
    const form = window.document.querySelector('[data-optins-form]');
    const pick = (selector, value) => {
        const select = form.querySelector(selector);
        select.value = value;
        select.dispatchEvent(new window.Event('change'));
    };
    return { window, form, pick, sent };
}

test('folders and variable names can be picked, and variables are one per line', async t => {
    const { form, pick, sent, window } = await sandboxSection(t, {
        choices: { folders: ['/work/app', '/work/lib'], env: ['KUBECONFIG', 'MU_ORCH_URL'] },
        workspaces: { '/work/app': { env: ['KUBECONFIG'], ro_paths: ['/etc/app'] } },
    });
    assert.equal(form.elements.namedItem('env').tagName, 'TEXTAREA');
    const folders = form.querySelector('[data-optins-folders]');
    assert.equal(folders.closest('[data-optins-pick]').hidden, false);
    assert.deepEqual(Array.from(folders.options, o => o.value), ['', '/work/app', '/work/lib']);

    // Picking a folder loads what it already has, so editing starts from the saved opt-ins.
    pick('[data-optins-folders]', '/work/app');
    assert.equal(form.elements.namedItem('folder').value, '/work/app');
    assert.equal(form.elements.namedItem('env').value, 'KUBECONFIG');
    assert.equal(form.elements.namedItem('ro_paths').value, '/etc/app');

    // Picking a variable adds it on its own line, once.
    pick('[data-optins-env]', 'MU_ORCH_URL');
    pick('[data-optins-env]', 'MU_ORCH_URL');
    assert.equal(form.elements.namedItem('env').value, 'KUBECONFIG\nMU_ORCH_URL');

    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    for (let i = 0; i < 5; i += 1) await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(sent, [{ folder: '/work/app', env: ['KUBECONFIG', 'MU_ORCH_URL'], ro_paths: ['/etc/app'], pci_devices: [] }]);
});

test('with nothing to offer the pickers stay hidden and typing still works', async t => {
    const { form } = await sandboxSection(t, { choices: { folders: [], env: [] } });
    for (const el of form.querySelectorAll('[data-optins-pick]')) assert.equal(el.hidden, true);
    assert.equal(form.elements.namedItem('folder').disabled, false);
});

test('GPUs are picked by checkbox, any vendor, and a folder brings back its saved picks', async t => {
    const devices = [
        { address: '0000:04:00.0', name: 'NVIDIA GeForce RTX 3060', driver: 'nvidia', usable: true },
        { address: '0000:09:00.0', name: 'Intel Arc B580', driver: 'xe', usable: true },
        { address: '0000:0a:00.0', name: 'Unbound accelerator', driver: '', usable: false },
    ];
    const { window, form, pick, sent } = await sandboxSection(t, {
        choices: { folders: ['/work/app'], env: [], devices },
        workspaces: { '/work/app': { env: [], ro_paths: [], pci_devices: ['0000:09:00.0'] } },
    });
    const boxes = Array.from(form.querySelectorAll('input[name=pci]'));
    assert.equal(form.querySelector('[data-optins-devices]').hidden, false);
    assert.deepEqual(boxes.map(b => b.value), devices.map(d => d.address));
    // A device with no driver bound can't be passed through, so it can't be ticked.
    assert.deepEqual(boxes.map(b => b.disabled), [false, false, true]);

    pick('[data-optins-folders]', '/work/app');
    assert.deepEqual(boxes.filter(b => b.checked).map(b => b.value), ['0000:09:00.0']);

    boxes[0].checked = true;
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    for (let i = 0; i < 5; i += 1) await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(sent.map(b => b.pci_devices), [['0000:04:00.0', '0000:09:00.0']]);
});

test('with no GPUs on the machine the device list stays hidden', async t => {
    const { form } = await sandboxSection(t, { choices: { folders: [], env: [], devices: [] } });
    assert.equal(form.querySelector('[data-optins-devices]').hidden, true);
});
