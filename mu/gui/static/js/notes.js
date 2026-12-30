// Notes page: the list, the page editor (notes-editor.min.js), the whiteboard
// (notes_board.js) and agents' drafts to approve. Saves are automatic and versioned.
(function () {
    'use strict';
    const $ = (id) => document.getElementById(id);
    let doc = null;       // {id, version, canvas}
    let draft = null;     // the draft under review
    let editor = null;    // the page editor of the open note
    let source = false;   // editing the Markdown itself
    let edited = false;   // the page editor holds changes the source box lacks
    let board = null;
    let panels = null;
    let uploads = null;
    let tree = null;
    let timer = 0;
    let dirty = false;
    let saving = Promise.resolve();
    let token = '';

    const toast = (message, tone) => window.WashToast.show(message, tone);
    const isCanvas = (id) => id.endsWith('.canvas');
    const newId = () => Math.random().toString(36).slice(2, 10);
    const hashFor = (id) => '#/' + encodeURIComponent(id);
    const draftHash = (id) => '#draft:' + encodeURIComponent(id);
    const baseName = (id) => id.slice(id.lastIndexOf('/') + 1).replace(/\.canvas$/, '');
    const folderOf = (id) => id.slice(0, Math.max(id.lastIndexOf('/'), 0));
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    async function api(path, method, body) {
        const headers = {};
        if (method) {
            token = token || (await (await fetch('/api/csrf')).json()).token;
            headers['x-mucli-csrf'] = token;
            headers['content-type'] = 'application/json';
        }
        const res = await fetch('/api/notes' + path, {
            method: method || 'GET', headers, cache: 'no-store', body: body && JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (res.status === 403) token = '';
            throw new Error(data.detail || `Request failed (${res.status})`);
        }
        return data;
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function icon(name) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        svg.setAttribute('class', 'w-icon');
        svg.setAttribute('aria-hidden', 'true');
        use.setAttribute('href', `/static/icons/wash.svg#i-${name}`);
        svg.append(use);
        return svg;
    }

    function markdown(target, text) {
        const source = text.replace(
            /@?\[\[([^\[\]\n|#]+)(?:#[^\[\]\n|]*)?(?:\|([^\[\]\n]*))?\]\]/g,
            (_, to, label) => `[${label || to}](${hashFor(to.trim())})`);
        target.innerHTML = DOMPurify.sanitize(marked.parse(source, { gfm: true, breaks: true }));
        target.querySelectorAll('blockquote').forEach((quote) => {
            const first = quote.querySelector('p')?.firstChild;
            const marker = first?.nodeType === 3 && /^\[!(note|info|tip|warning|danger)\][ \t]*/i.exec(first.data);
            if (!marker) return;
            const kind = marker[1].toLowerCase();
            quote.dataset.callout = kind;
            quote.dataset.title = kind[0].toUpperCase() + kind.slice(1);
            first.data = first.data.slice(marker[0].length);
        });
        // ![name|width](file): sized images, and players for other media.
        target.querySelectorAll('img').forEach((image) => {
            const sized = /^(.*)\|(\d+)$/.exec(image.alt);
            const src = image.getAttribute('src') || '';
            const node = window.MuEditor.kindOf(src) === 'image'
                ? image : window.MuEditor.mediaElement(src, sized ? sized[1] : image.alt);
            if (sized) { node.style.width = `${sized[2]}px`; if (node === image) image.alt = sized[1]; }
            if (node !== image) image.replaceWith(node);
        });
    }

    // ---- list ----
    function listItem(href, glyph, label, current) {
        const link = el('a', 'notes-item');
        link.href = href;
        if (current) link.setAttribute('aria-current', 'page');
        link.append(icon(glyph), el('span', '', label));
        if (href.startsWith('#/')) {   // drag a note onto a page or a board
            link.addEventListener('dragstart', (event) => {
                event.dataTransfer.setData('application/x-mu-note', decodeURIComponent(href.slice(2)));
            });
        }
        return link;
    }

    async function refreshList() {
        const query = $('notes-search').value.trim();
        const [{ notes, folders }, { drafts }] = await Promise.all([api('?q=' + encodeURIComponent(query)), api('/drafts')]);
        const rows = [];
        if (drafts.length) {
            rows.push(el('h2', 'notes-group', 'Waiting for you'));
            drafts.forEach((item) => {
                const link = listItem(draftHash(item.id), 'sparkles', baseName(item.id), draft && draft.id === item.id);
                link.dataset.draft = '';
                link.title = item.summary;
                rows.push(link);
            });
        }
        if (drafts.length) rows.push(el('h2', 'notes-group', 'Notes'));
        tree.show({ notes, folders, query, before: rows }, doc?.id);
        if (!query) {
            const maps = notes.filter((n) => n.kind === 'canvas').length;
            $('notes-state').textContent = [
                drafts.length ? `${plural(drafts.length, 'draft')} waiting for you` : '',
                notes.length - maps ? plural(notes.length - maps, 'note') : '',
                maps ? plural(maps, 'mind map') : '',
            ].filter(Boolean).join(' · ');
        }
    }

    // ---- saving ----
    const content = () => {
        if (doc.canvas) return JSON.stringify(board.data(), null, 2);
        return source || !edited ? $('notes-source').value : editor.get();
    };

    function changed() {
        dirty = true;
        $('notes-status').textContent = 'Editing…';
        clearTimeout(timer);
        timer = setTimeout(save, 700);
    }

    // Saves run one at a time so each one carries the version the last one returned.
    function save() {
        clearTimeout(timer);
        saving = saving.then(async () => {
            if (!doc || !dirty) return;
            const target = doc;
            const body = { id: target.id, content: content(), version: target.version };
            dirty = false;
            try {
                target.version = (await api('/doc', 'PUT', body)).version;
                if (!dirty) $('notes-status').textContent = 'Saved';
            } catch (error) {
                dirty = true;
                $('notes-status').textContent = 'Not saved';
                toast(error.message, 'danger');
            }
        });
        return saving;
    }

    // ---- views ----
    function panel(name) {
        $('notes-empty').hidden = name !== 'empty';
        $('notes-doc').hidden = name !== 'doc';
        $('notes-draft').hidden = name !== 'draft';
        $('notes-panes').dataset.show = name === 'empty' ? 'list' : 'main';
    }

    function show(data) {
        panels.close();
        draft = null;
        editor?.destroy();
        editor = null;
        $('notes-rich').replaceChildren();
        edited = false;
        doc = data && { id: data.id, version: data.version, canvas: isCanvas(data.id) };
        panel(doc ? 'doc' : 'empty');
        if (doc) {
            $('notes-doc').dataset.kind = doc.canvas ? 'canvas' : 'note';
            $('notes-name').value = doc.id.replace(/\.canvas$/, '');
            $('notes-crumb').textContent = folderOf(doc.id);
            $('notes-status').textContent = '';
            $('notes-mode').hidden = doc.canvas;
            $('notes-body').hidden = doc.canvas;
            $('notes-map').hidden = !doc.canvas;
            if (doc.canvas) {
                let map = {};
                try { map = JSON.parse(data.content || '{}'); } catch { toast('This mind map file is not valid JSON.', 'danger'); }
                board.load(map);
            } else {
                $('notes-source').value = data.content;
                startEditor(data.content);
            }
            $('notes-comments').textContent = 'Comments';
            panels.count();
            $('notes-links').replaceChildren();
            if (data.backlinks.length) $('notes-links').append(el('span', '', 'Linked from'));
            data.backlinks.forEach((source) => {
                const link = el('a', '', baseName(source));
                link.href = hashFor(source);
                $('notes-links').append(link);
            });
        }
        refreshList();
    }

    // Swap an upload's placeholder on the open page or board. False if it is not there.
    function settleOpen(mark, saved, name, card) {
        if (!doc) return false;
        if (doc.canvas) return board.settle(mark, card);
        if (!source) return editor.settle(mark, saved && { src: saved.url, alt: name });
        const box = $('notes-source');
        const next = uploads.swap(box.value, mark, saved, name);
        if (next === box.value) return false;
        box.value = next;
        changed();
        return true;
    }

    // Move or rename a note or a folder. Links elsewhere are rewritten, so reload the open page.
    async function move(id, to, isFolder) {
        await save();
        if (dirty) return;
        const moved = (await api(isFolder ? '/folder/rename' : '/rename', 'POST', { id, to })).id;
        if (!doc) return;
        const inside = doc.id === id || (isFolder && doc.id.startsWith(`${id}/`));
        const next = inside ? moved + doc.id.slice(id.length) : doc.id;
        history.replaceState(null, '', hashFor(next));
        await open(next);
    }

    function startEditor(text) {
        editor = window.MuEditor.create({
            element: $('notes-rich'),
            toolbar: $('notes-tools'),
            upload: (file, mark) => void uploads.start(file, mark),
            notes: async (query) => (await api('?q=' + encodeURIComponent(query))).notes.map((n) => n.id),
            navigate: (to) => { location.hash = hashFor(to); },
            onChange: () => { edited = true; changed(); },
        });
        const lossless = editor.set(text);
        setMode(!lossless);
        if (!lossless) $('notes-status').textContent = 'Shown as source to keep its formatting';
    }

    function setMode(asSource) {
        source = asSource;
        $('notes-page-tab').setAttribute('aria-pressed', String(!source));
        $('notes-source-tab').setAttribute('aria-pressed', String(source));
        $('notes-tools').hidden = source;
        $('notes-tidy').hidden = !source;
        $('notes-rich').hidden = source;
        $('notes-source').hidden = !source;
    }

    function switchMode(asSource) {
        if (asSource === source) return;
        if (asSource) {
            if (edited) $('notes-source').value = editor.get();
        } else if (!editor.set($('notes-source').value)) {
            toast('The page view would lose some of this Markdown, so it stays as source.', 'info');
            return;
        }
        edited = false;
        setMode(asSource);
    }

    async function open(id) {
        await save();
        // Never throw away text that could not be saved.
        if (dirty) return;
        if (!id) return show(null);
        try {
            show(await api('/doc?id=' + encodeURIComponent(id)));
        } catch (error) {
            toast(error.message, 'danger');
            show(null);
        }
    }

    // ---- drafts ----
    function draftView(preview) {
        $('draft-diff-tab').setAttribute('aria-pressed', String(!preview));
        $('draft-preview-tab').setAttribute('aria-pressed', String(preview));
        $('draft-diff').hidden = preview;
        $('draft-preview').hidden = !preview;
    }

    async function openDraft(id) {
        await save();
        if (dirty) return;
        try {
            draft = await api('/draft?id=' + encodeURIComponent(id));
        } catch (error) {
            toast(error.message, 'danger');
            return show(null);
        }
        doc = null;
        panel('draft');
        $('draft-crumb').textContent = draft.new
            ? `New ${isCanvas(draft.id) ? 'mind map' : 'note'} from an agent` : 'Change from an agent';
        $('draft-title').textContent = draft.id.replace(/\.canvas$/, '');
        $('draft-summary').textContent = draft.stale
            ? 'You edited this note after the draft was written. Discard it and ask again.'
            : draft.summary;
        $('draft-approve').disabled = draft.stale;
        $('draft-mode').hidden = draft.new;
        $('draft-diff').replaceChildren(window.renderDiff(draft.diff));
        markdown($('draft-preview'), draft.preview);
        draftView(draft.new);
        refreshList();
    }

    async function decide(approve) {
        const id = draft.id;
        try {
            if (approve) await api('/draft/approve', 'POST', { id });
            else await api('/draft?id=' + encodeURIComponent(id), 'DELETE');
        } catch (error) {
            toast(error.message, 'danger');
            return;
        }
        toast(approve ? 'Draft saved to your notes' : 'Draft discarded', 'ok');
        history.replaceState(null, '', approve ? hashFor(id) : location.pathname + location.search);
        await open(approve ? id : '');
    }

    // A [[link]] to a note that does not exist yet creates it.
    async function followHash() {
        if (location.hash.startsWith('#upload-')) {   // a placeholder link, not a note
            history.replaceState(null, '', doc ? hashFor(doc.id) : location.pathname + location.search);
            return;
        }
        if (location.hash.startsWith('#draft:')) {
            await openDraft(decodeURIComponent(location.hash.slice('#draft:'.length)));
            return;
        }
        const id = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
        if (doc && doc.id === id) return;
        if (id) {
            try {
                await api('/doc?id=' + encodeURIComponent(id));
            } catch {
                try {
                    await api('/doc', 'PUT', { id, content: '' });
                } catch (error) {
                    toast(error.message, 'danger');
                }
            }
        }
        await open(id);
    }

    async function create(canvas, folder = '') {
        const taken = new Set((await api('')).notes.map((n) => n.id.toLowerCase()));
        const base = (folder ? `${folder}/` : '') + (canvas ? 'Untitled map' : 'Untitled');
        const suffix = canvas ? '.canvas' : '';
        let id = base + suffix;
        for (let i = 2; taken.has(id.toLowerCase()); i += 1) id = `${base} ${i}${suffix}`;
        const start = canvas
            ? JSON.stringify({ nodes: [{ id: newId(), type: 'text', text: 'Main idea', x: 0, y: 0, width: 220, height: 64 }], edges: [] })
            : '';
        try {
            await api('/doc', 'PUT', { id, content: start });
            location.hash = hashFor(id);
        } catch (error) {
            toast(error.message, 'danger');
        }
    }

    async function rename() {
        const to = $('notes-name').value.trim() + (doc.canvas ? '.canvas' : '');
        if (to === doc.id) return;
        await save();
        try {
            doc.id = (await api('/rename', 'POST', { id: doc.id, to })).id;
            history.replaceState(null, '', hashFor(doc.id));
            $('notes-crumb').textContent = folderOf(doc.id);
            refreshList();
        } catch (error) {
            toast(error.message, 'danger');
            $('notes-name').value = doc.id.replace(/\.canvas$/, '');
        }
    }

    // The open note, when it is ``id`` or sits inside the folder ``id``.
    const isOpen = (id, isFolder) => !!doc && (doc.id === id || (!!isFolder && doc.id.startsWith(`${id}/`)));

    function closeDoc() {
        history.replaceState(null, '', location.pathname + location.search);
        show(null);
    }

    async function remove(id, isFolder) {
        const ok = await window.WashConfirm({
            title: isFolder ? 'Delete folder' : 'Delete note',
            message: isFolder ? `\u201c${id}\u201d and every note in it will be deleted from disk.`
                : `\u201c${id}\u201d will be deleted from disk.`,
            confirmLabel: isFolder ? 'Delete folder' : 'Delete note', tone: 'danger',
        });
        if (!ok) return;
        const current = isOpen(id, isFolder);
        if (current) {
            clearTimeout(timer);
            dirty = false;
        }
        await saving;
        await api((isFolder ? '/folder?id=' : '/doc?id=') + encodeURIComponent(id), 'DELETE');
        if (current) closeDoc();
    }

    async function archive(id, isFolder) {
        await save();
        // Never archive over text that could not be saved.
        if (dirty) return;
        const current = isOpen(id, isFolder);
        await api('/archive', 'POST', { id, folder: !!isFolder });
        toast(`Archived ${id}`, 'ok');
        if (current) closeDoc();
    }

    async function copyReference(id) {
        const reference = `@[[${id}]]`;
        // The app's web view has no clipboard on a plain-HTTP server; the app copies instead.
        if (window.ReactNativeWebView) {
            window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'copy', text: reference }));
            return;
        }
        try {
            await navigator.clipboard.writeText(reference);
            toast(`Copied ${reference}`, 'ok');
        } catch {
            toast(`Copy this: ${reference}`, 'info');
        }
    }

    // The list can be hidden so a note gets the whole width; remembered per browser.
    function setListHidden(hidden) {
        $('notes-panes').toggleAttribute('data-list-hidden', hidden);
        const button = $('notes-toggle-list');
        const label = hidden ? 'Show the notes list' : 'Hide the notes list';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-expanded', String(!hidden));
        localStorage.setItem('mu.notes.listHidden', hidden ? '1' : '');
    }

    document.addEventListener('DOMContentLoaded', () => {
        const home = () => { location.hash = ''; };
        $('notes-new').addEventListener('click', () => void create(false));
        $('notes-new-map').addEventListener('click', () => void create(true));
        $('notes-search').addEventListener('input', () => void refreshList());
        $('notes-source').addEventListener('input', changed);
        $('notes-name').addEventListener('change', () => void rename());
        $('notes-page-tab').addEventListener('click', () => switchMode(false));
        $('notes-source-tab').addEventListener('click', () => switchMode(true));
        $('notes-delete').addEventListener('click', () => void remove(doc.id).catch((e) => toast(e.message, 'danger')));
        setListHidden(!!localStorage.getItem('mu.notes.listHidden'));
        $('notes-toggle-list').addEventListener('click',
            () => setListHidden(!$('notes-panes').hasAttribute('data-list-hidden')));
        $('notes-back').addEventListener('click', home);
        $('draft-back').addEventListener('click', home);
        $('draft-diff-tab').addEventListener('click', () => draftView(false));
        $('draft-preview-tab').addEventListener('click', () => draftView(true));
        $('draft-approve').addEventListener('click', () => void decide(true));
        $('draft-discard').addEventListener('click', () => void decide(false));
        $('notes-copy').addEventListener('click', async () => {
            const reference = `@[[${doc.id}]]`;
            try {
                await navigator.clipboard.writeText(reference);
                toast(`Copied ${reference}`, 'ok');
            } catch {
                toast(`Copy this: ${reference}`, 'info');
            }
        });
        panels = window.MuNotePanels({
            api,
            toast,
            current: () => doc?.id,
            flush: save,
            reload: open,
            refresh: refreshList,
        });
        let quoted = '';
        $('notes-comments').addEventListener('pointerdown', () => {
            const selection = window.getSelection();
            quoted = $('notes-rich').contains(selection.anchorNode) ? selection.toString().trim() : '';
        });
        $('notes-comments').addEventListener('click', () => { panels.comments(quoted); quoted = ''; });
        $('notes-history').addEventListener('click', panels.history);
        $('notes-cleanup').addEventListener('click', panels.cleanup);
        $('notes-archived').addEventListener('click', panels.archived);
        $('notes-archive').addEventListener('click', () => void archive(doc.id).catch((e) => toast(e.message, 'danger')));
        $('notes-tidy').addEventListener('click', () => {
            const before = $('notes-source').value;
            const after = editor.tidy(before);
            if (after === null) return toast('Tidying would drop some of this Markdown, so it is unchanged.', 'info');
            if (after === before) return toast('Already tidy', 'info');
            $('notes-source').value = after;
            changed();
        });
        // Agents can comment while the page is open.
        window.addEventListener('focus', panels.count);
        uploads = window.MuNoteUploads({ api, toast, status: $('notes-uploads'), settleOpen });
        tree = window.MuNoteTree({
            list: $('notes-list'), api, toast, el, icon, create, move, refresh: refreshList,
            remove, archive, copy: copyReference,
            noteItem: (note, label) => listItem(
                hashFor(note.id), note.kind === 'canvas' ? 'git-branch' : 'file-text',
                label.replace(/\.canvas$/, ''), doc && doc.id === note.id),
        });
        $('notes-new-folder').addEventListener('click', () => tree.newFolder());
        board = window.MuBoard($('notes-map'), {
            onChange: changed,
            upload: (file, mark) => void uploads.start(file, mark),
            toast,
            renderMarkdown: markdown,
            readNote: (id) => api('/doc?id=' + encodeURIComponent(id)),
            noteHref: hashFor,
        });
        // A file dropped beside the target must not replace the page.
        ['dragover', 'drop'].forEach((type) => window.addEventListener(type, (event) => {
            if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
        }));
        window.addEventListener('hashchange', () => void followHash());
        // A draft can arrive while the page is open.
        window.addEventListener('focus', () => void refreshList());
        setInterval(() => { if (!document.hidden) void refreshList(); }, 15000);
        window.addEventListener('pagehide', () => void save());
        window.addEventListener('beforeunload', (event) => { if (dirty) void save();
            if (dirty || uploads.busy()) event.preventDefault(); });
        void refreshList();
        void followHash();
    });
})();
