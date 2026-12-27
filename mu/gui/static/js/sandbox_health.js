/* Settings → Sandbox (mu/sandbox/health.py): one row per capability and per check, with the
 * fix hint, and a Re-run. Live updates arrive as the `sandbox_health` SSE event, which app.js
 * re-dispatches as the window event `mu:sandbox-health`. */
(function () {
    'use strict';
    const box = document.querySelector('[data-sandbox-health]');
    if (!box) return;
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const caps = box.querySelector('[data-sandbox-caps]');
    const checks = box.querySelector('[data-sandbox-checks]');
    const state = box.querySelector('[data-sandbox-state]');
    const run = box.querySelector('[data-sandbox-run]');
    // Health status → the shared status vocabulary (vocabulary.json `status`).
    const STATUS = { ok: 'done', warn: 'waiting', fail: 'failed', blocked: 'pending' };
    const CAP_TITLES = { file_tools: 'File tools', bash: 'Shell', network: 'Network', ssh: 'SSH', docker: 'Docker', display: 'Virtual screen' };

    function sign(status) {
        const vocab = (window.WASH && window.WASH.vocabulary && window.WASH.vocabulary.status) || {};
        const spec = vocab[status] || { glyph: '○' };
        return `<span class="w-sign" data-status="${esc(status)}" aria-hidden="true">${esc(spec.glyph)}</span>`;
    }

    const problems = box.querySelector('[data-sandbox-problems]');
    const details = box.querySelector('[data-sandbox-details]');

    function render(snap) {
        // One sentence from the server (health.Snapshot.headline), then what works in plain words.
        state.textContent = snap.headline || '';
        caps.innerHTML = Object.entries(snap.capabilities || {}).map(([key, c]) => `<li class="w-row">
                ${sign(c.available ? 'done' : 'failed')}
                <span class="w-row__main"><span class="w-row__title">${esc(c.label || `${CAP_TITLES[key] || key} ${c.available ? 'works' : 'off'}`)}</span>
                ${c.available ? '' : `<span class="w-row__sub">Because: ${esc(c.reason)}</span>`}</span></li>`).join('');
        // Each root cause once, with what it turns off, the fix and a copyable command.
        const list = snap.problems || [];
        problems.hidden = !list.length;
        problems.innerHTML = list.map(p => `<li class="w-row" data-problem="${esc(p.check)}">
                ${sign(p.severity === 'fail' ? 'failed' : 'waiting')}
                <span class="w-row__main"><span class="w-row__title">${esc(p.title)}${p.affects && p.affects.length ? ` · turns off ${esc(p.affects.join(', '))}` : ''}</span>
                <span class="w-row__sub">${esc(p.detail)}</span>
                ${p.fix ? `<span class="w-row__sub">Fix: ${esc(p.fix)}</span>` : ''}
                ${p.command ? `<code class="w-code" data-copy="${esc(p.command)}" title="Click to copy">${esc(p.command)}</code>` : ''}</span></li>`).join('');
        problems.querySelectorAll('[data-copy]').forEach(el => {
            el.onclick = () => navigator.clipboard?.writeText(el.dataset.copy).then(() => window.WashToast?.show('Copied', 'ok'));
        });
        checks.innerHTML = (snap.checks || []).map(c => `<li class="w-row" data-check="${esc(c.id)}">
                ${sign(STATUS[c.status] || 'pending')}
                <span class="w-row__main"><span class="w-row__title">${esc(c.title)}</span>
                <span class="w-row__sub">${esc(c.detail)}</span></span></li>`).join('');
        if (details && list.length === 0) details.open = false;
    }

    async function load() {
        try {
            const res = await fetch('/api/sandbox/health', { credentials: 'same-origin' });
            render(await res.json());
        } catch (err) { state.textContent = `Couldn't read sandbox health: ${err.message}`; }
    }

    async function rerun() {
        run.disabled = true;
        try {
            const token = (await (await fetch('/api/csrf', { credentials: 'same-origin' })).json()).token;
            const res = await fetch('/api/sandbox/health/run', {
                method: 'POST', credentials: 'same-origin',
                headers: { 'x-mucli-csrf': token },
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
            render(data);
            window.WashToast?.show(data.headline || 'Checked', 'ok');
        } catch (err) { window.WashToast?.show(err.message, 'danger'); }
        finally { run.disabled = false; }
    }

    // ---- Workspace opt-ins (operator-only; PUT /api/sandbox/optins) ----
    const optList = box.querySelector('[data-optins-list]');
    const optForm = box.querySelector('[data-optins-form]');

    function renderOptins(workspaces) {
        const rows = Object.entries(workspaces || {});
        optList.innerHTML = rows.length ? rows.map(([folder, o]) => `<li class="w-row">
                <button type="button" class="w-row__main" data-optins-edit="${esc(folder)}">
                <span class="w-row__title">${esc(folder)}</span>
                <span class="w-row__sub">${o.env.length ? `env ${esc(o.env.join(', '))}` : 'no env'} · ${o.ro_paths.length ? `read-only ${esc(o.ro_paths.join(', '))}` : 'no extra folders'}</span>
                </button></li>`).join('')
            : '<li class="w-row"><span class="w-row__main"><span class="w-row__sub">No opt-ins. Workspaces get only their attached folders and toolchains.</span></span></li>';
        optList.querySelectorAll('[data-optins-edit]').forEach(btn => {
            btn.onclick = () => {
                const o = workspaces[btn.dataset.optinsEdit];
                optForm.elements.namedItem('folder').value = btn.dataset.optinsEdit;
                optForm.elements.namedItem('env').value = o.env.join('\n');
                optForm.elements.namedItem('ro_paths').value = o.ro_paths.join('\n');
                optForm.elements.namedItem('folder').focus();
            };
        });
    }

    // Click-to-pick choices: folders saved sessions use, and this machine's variable names
    // (never values; provider keys are not offered). Typing still works for anything else.
    const folderPick = optForm.querySelector('[data-optins-folders]');
    const envPick = optForm.querySelector('[data-optins-env]');
    let optinState = {};
    const envNames = () => optForm.elements.namedItem('env').value.split(/[\s,]+/).map(x => x.trim()).filter(Boolean);

    function fillPick(select, placeholder, values) {
        select.innerHTML = `<option value="">${esc(placeholder)}</option>`
            + values.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
        select.closest('[data-optins-pick]').hidden = !values.length;
    }

    const deviceBox = optForm.querySelector('[data-optins-devices]');
    const deviceList = optForm.querySelector('[data-optins-device-list]');
    const pickedDevices = () => Array.from(deviceList.querySelectorAll('input[name=pci]:checked'), i => i.value);
    function setDevices(addresses) {
        const on = new Set(addresses || []);
        deviceList.querySelectorAll('input[name=pci]').forEach(i => { i.checked = on.has(i.value); });
    }
    // One checkbox per GPU or accelerator on this machine; any vendor, picked by PCI address.
    function fillDevices(devices) {
        deviceList.innerHTML = devices.map(d => `<label class="w-field w-field--check"><input type="checkbox" name="pci" value="${esc(d.address)}"${d.usable ? '' : ' disabled'}> <span class="w-field__label">${esc(d.name)}</span> <span class="w-row__sub">${esc(d.address)}${d.driver ? ' · ' + esc(d.driver) : ''}${d.usable ? '' : ' · no usable device nodes'}</span></label>`).join('');
        deviceBox.hidden = !devices.length;
    }

    function useFolder(folder) {
        optForm.elements.namedItem('folder').value = folder;
        const o = optinState[folder];
        optForm.elements.namedItem('env').value = o ? o.env.join('\n') : '';
        optForm.elements.namedItem('ro_paths').value = o ? o.ro_paths.join('\n') : '';
        setDevices(o && o.pci_devices);
    }

    folderPick.onchange = () => {
        if (folderPick.value) useFolder(folderPick.value);
        folderPick.value = '';
    };
    envPick.onchange = () => {
        const name = envPick.value;
        envPick.value = '';
        if (!name || envNames().includes(name)) return;
        const current = optForm.elements.namedItem('env').value.replace(/\s+$/, '');
        optForm.elements.namedItem('env').value = current ? `${current}\n${name}` : name;
    };

    async function loadChoices() {
        try {
            const res = await fetch('/api/sandbox/optins/choices', { credentials: 'same-origin' });
            if (!res.ok) return;
            const data = await res.json();
            fillPick(folderPick, 'Pick a workspace folder…', data.folders || []);
            fillPick(envPick, 'Add an environment variable…', data.env || []);
            fillDevices(data.devices || []);
            const folder = optForm.elements.namedItem('folder').value.trim();
            if (folder && optinState[folder]) setDevices(optinState[folder].pci_devices);
        } catch { /* choices are a convenience; typing still works */ }
    }

    async function loadOptins() {
        try {
            const res = await fetch('/api/sandbox/optins', { credentials: 'same-origin' });
            optinState = (await res.json()).workspaces || {};
            renderOptins(optinState);
        } catch (err) { optList.innerHTML = `<li class="w-row"><span class="w-row__sub">${esc(err.message)}</span></li>`; }
    }

    optForm.onsubmit = async ev => {
        ev.preventDefault();
        const split = (s, re) => s.split(re).map(x => x.trim()).filter(Boolean);
        try {
            const token = (await (await fetch('/api/csrf', { credentials: 'same-origin' })).json()).token;
            const res = await fetch('/api/sandbox/optins', {
                method: 'PUT', credentials: 'same-origin',
                headers: { 'x-mucli-csrf': token, 'content-type': 'application/json' },
                body: JSON.stringify({
                    folder: optForm.elements.namedItem('folder').value.trim(),
                    env: envNames(),
                    ro_paths: split(optForm.elements.namedItem('ro_paths').value, /\n+/),
                    pci_devices: pickedDevices(),
                }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
            window.WashToast?.show('Opt-ins saved', 'ok');
            loadOptins();
        } catch (err) { window.WashToast?.show(err.message, 'danger'); }
    };

    run.onclick = rerun;
    window.addEventListener('mu:sandbox-health', ev => render(ev.detail));
    load();
    loadOptins();
    loadChoices();

    // Defaults for new sessions: each switch saves as soon as it changes.
    const defForm = box.querySelector('[data-defaults-form]');
    async function loadDefaults() {
        try {
            const res = await fetch('/api/sandbox/defaults', { credentials: 'same-origin' });
            if (!res.ok) return;
            const s = (await res.json()).settings;
            for (const k of ['toolchains', 'bash', 'network', 'ssh', 'docker', 'window', 'limits']) defForm[k].checked = !!s[k];
            defForm.grant_minutes.value = s.grant_minutes;
        } catch { /* the form keeps its blanks */ }
    }
    async function saveDefaults(patch) {
        try {
            const token = (await (await fetch('/api/csrf', { credentials: 'same-origin' })).json()).token;
            const res = await fetch('/api/sandbox/defaults', {
                method: 'PUT', credentials: 'same-origin',
                headers: { 'x-mucli-csrf': token, 'content-type': 'application/json' },
                body: JSON.stringify(patch),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
            window.WashToast?.show('Defaults saved', 'ok');
        } catch (e) { window.WashToast?.show(e.message, 'danger'); }
        loadDefaults();
    }
    if (defForm) {
        defForm.addEventListener('change', ev => {
            const el = ev.target;
            saveDefaults({ [el.name]: el.type === 'checkbox' ? el.checked : Number(el.value) || 15 });
        });
        defForm.addEventListener('submit', ev => ev.preventDefault());
        loadDefaults();
    }
})();
