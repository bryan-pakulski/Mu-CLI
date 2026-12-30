// "@" picker for notes on any textarea marked data-note-mentions. It opens at the top level
// and drills into folders ("@infra/"); picking a note inserts @[[note]], and the server
// attaches that note's content to the message.
(function () {
    'use strict';
    const LIMIT = 50;
    let field = null;
    let menu = null;
    let items = [];     // {label, path, kind: 'up' | 'folder' | 'note'}
    let index = 0;
    let request = 0;

    const query = () => /(?:^|\s)@([^@\[\]\n]{0,200})$/.exec(field.value.slice(0, field.selectionStart));
    const parentOf = (id) => id.slice(0, Math.max(id.lastIndexOf('/'), 0));
    const leafOf = (id) => id.slice(id.lastIndexOf('/') + 1);

    function close() {
        request += 1;
        if (menu) menu.remove();
        menu = null;
    }

    // Replace everything typed after "@" with ``text``.
    function write(from, text) {
        field.setRangeText(text, from, field.selectionStart, 'end');
        field.focus();
        field.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function pick(item) {
        const at = field.value.lastIndexOf('@', field.selectionStart - 1);
        if (item.kind === 'note') {
            close();
            write(at, `@[[${item.path}]] `);
        } else {
            write(at + 1, item.path ? `${item.path}/` : '');
        }
    }

    function render() {
        if (!menu) {
            menu = document.createElement('ul');
            menu.className = 'note-mentions';
            menu.setAttribute('role', 'listbox');
            menu.setAttribute('aria-label', 'Notes');
            (field.closest('dialog') || document.body).append(menu);
        }
        menu.replaceChildren(...items.map((item, i) => {
            const row = document.createElement('li');
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(i === index));
            row.dataset.kind = item.kind;
            row.textContent = item.label;
            row.addEventListener('pointerdown', (event) => { event.preventDefault(); pick(item); });
            return row;
        }));
        const box = field.getBoundingClientRect();
        const above = box.top > 260;
        Object.assign(menu.style, {
            left: box.left + 'px',
            width: Math.min(box.width, 420) + 'px',
            top: above ? '' : box.bottom + 4 + 'px',
            bottom: above ? window.innerHeight - box.top + 4 + 'px' : '',
        });
        menu.children[index]?.scrollIntoView({ block: 'nearest' });
    }

    // What to list for "@<typed>": the folder's own folders and notes, or, once a name is
    // being typed, every match anywhere below it.
    async function choices(typed) {
        const slash = typed.lastIndexOf('/');
        const folder = typed.slice(0, Math.max(slash, 0));
        const term = typed.slice(slash + 1);
        const res = await fetch('/api/notes?q=' + encodeURIComponent(term));
        if (!res.ok) return [];
        const { notes, folders } = await res.json();
        if (folder && !folders.includes(folder)) return [];
        const below = (id) => !folder || id.startsWith(folder + '/');
        const relative = (id) => (folder ? id.slice(folder.length + 1) : id);
        const needle = term.toLowerCase();
        const dirs = folders.filter((id) => below(id)
            && (needle ? leafOf(id).toLowerCase().includes(needle) : parentOf(id) === folder));
        const files = notes.filter((n) => below(n.id) && (needle || parentOf(n.id) === folder));
        return [
            ...(folder ? [{ kind: 'up', label: `\u2039 ${folder}`, path: parentOf(folder) }] : []),
            ...dirs.map((id) => ({ kind: 'folder', label: `${relative(id)}/`, path: id })),
            ...files.map((n) => ({ kind: 'note', label: relative(n.id), path: n.id })),
        ].slice(0, LIMIT);
    }

    document.addEventListener('input', async (event) => {
        const target = event.target;
        if (!target.matches || !target.matches('textarea[data-note-mentions]')) return;
        field = target;
        const match = query();
        if (!match) return close();
        const mine = ++request;
        const found = await choices(match[1]);
        if (mine !== request) return;
        items = found;
        index = items.length > 1 && items[0].kind === 'up' ? 1 : 0;
        if (items.length) render(); else close();
    });

    // Capture phase: the picker takes Enter and the arrows before the composer sends.
    document.addEventListener('keydown', (event) => {
        if (!menu || event.target !== field) return;
        const pressed = event.key;
        const typed = query()?.[1] ?? '';
        if (pressed === 'ArrowDown') index = (index + 1) % items.length;
        else if (pressed === 'ArrowUp') index = (index + items.length - 1) % items.length;
        if (pressed === 'ArrowDown' || pressed === 'ArrowUp') render();
        else if (pressed === 'Enter' || pressed === 'Tab') pick(items[index]);
        else if (pressed === 'ArrowRight' && items[index].kind === 'folder') pick(items[index]);
        else if (pressed === 'ArrowLeft' && typed.endsWith('/') && items[0].kind === 'up') pick(items[0]);
        else if (pressed === 'Escape') close();
        else return;
        event.preventDefault();
        event.stopImmediatePropagation();
    }, true);

    document.addEventListener('focusout', (event) => { if (event.target === field) close(); });
})();
