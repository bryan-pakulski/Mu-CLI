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
    const STATUS = { ok: 'done', warn: 'waiting', fail: 'failed' };
    const CAP_TITLES = { file_tools: 'File tools', bash: 'Shell', network: 'Network', ssh: 'SSH' };

    function sign(status) {
        const vocab = (window.WASH && window.WASH.vocabulary && window.WASH.vocabulary.status) || {};
        const spec = vocab[status] || { glyph: '○' };
        return `<span class="w-sign" data-status="${esc(status)}" aria-hidden="true">${esc(spec.glyph)}</span>`;
    }

    function sentence(snap) {
        const off = Object.entries(snap.capabilities || {}).filter(([, c]) => !c.available);
        if (!off.length) return 'Sandboxed. Every capability is available.';
        return `Sandboxed · ${off.map(([k]) => (CAP_TITLES[k] || k).toLowerCase()).join(', ')} off. Fix the failing checks below.`;
    }

    function render(snap) {
        state.textContent = sentence(snap);
        caps.innerHTML = Object.entries(snap.capabilities || {}).map(([key, c]) => `<li class="w-row">
                ${sign(c.available ? 'done' : 'failed')}
                <span class="w-row__main"><span class="w-row__title">${esc(CAP_TITLES[key] || key)}</span>
                <span class="w-row__sub">${c.available ? 'Available' : esc(c.reason)}</span></span></li>`).join('');
        checks.innerHTML = (snap.checks || []).map(c => `<li class="w-row" data-check="${esc(c.id)}">
                ${sign(STATUS[c.status] || 'pending')}
                <span class="w-row__main"><span class="w-row__title">${esc(c.title)}</span>
                <span class="w-row__sub">${esc(c.detail)}${c.fix ? ` · ${esc(c.fix)}` : ''}</span></span></li>`).join('');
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
            window.WashToast?.show('Sandbox checks re-run', 'ok');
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
                optForm.folder.value = btn.dataset.optinsEdit;
                optForm.env.value = o.env.join(', ');
                optForm.ro_paths.value = o.ro_paths.join('\n');
                optForm.folder.focus();
            };
        });
    }

    async function loadOptins() {
        try {
            const res = await fetch('/api/sandbox/optins', { credentials: 'same-origin' });
            renderOptins((await res.json()).workspaces);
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
                    folder: optForm.folder.value.trim(),
                    env: split(optForm.env.value, /[,\s]+/),
                    ro_paths: split(optForm.ro_paths.value, /\n+/),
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
})();
