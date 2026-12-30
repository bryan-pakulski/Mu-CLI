// The Notes list as a folder tree: open and close folders, create, rename and delete them,
// and drag notes or folders to move them.
(function () {
    'use strict';
    const STORE = 'mu.notes.open';
    const NOTE = 'application/x-mu-note';
    const FOLDER = 'application/x-mu-folder';
    const parentOf = (id) => id.slice(0, Math.max(id.lastIndexOf('/'), 0));
    const leafOf = (id) => id.slice(id.lastIndexOf('/') + 1);
    const join = (folder, name) => (folder ? `${folder}/${name}` : name);

    window.MuNoteTree = function ({ list, api, toast, el, icon, noteItem, create, move, refresh, remove, archive, copy }) {
        const open = new Set(JSON.parse(localStorage.getItem(STORE) || '[]'));
        let naming = null;    // {parent} for a new folder, {id} for a rename
        let shown = null;     // the last data drawn, to redraw without fetching
        let revealed = null;

        const remember = () => localStorage.setItem(STORE, JSON.stringify([...open]));

        async function run(action) {
            try { await action(); } catch (error) { toast(error.message, 'danger'); }
            await refresh();
        }

        // Moves a note, or a folder and everything in it, into ``into`` ('' is the top).
        function drop(event, into) {
            const note = event.dataTransfer.getData(NOTE);
            const folder = event.dataTransfer.getData(FOLDER);
            const id = note || folder;
            if (!id) return;
            event.preventDefault();
            event.stopPropagation();
            const to = join(into, leafOf(id));
            if (to === id) return;
            if (into) open.add(into);
            remember();
            void run(() => move(id, to, !note));
        }

        const accepts = (event) => [NOTE, FOLDER].some((type) => event.dataTransfer.types.includes(type));
        list.addEventListener('dragover', (event) => { if (accepts(event)) event.preventDefault(); });
        list.addEventListener('drop', (event) => drop(event, ''));

        function nameInput(value, done) {
            const input = el('input', 'notes-tree__input');
            input.value = value;
            input.setAttribute('aria-label', 'Folder name');
            input.placeholder = 'Folder name';
            let settled = false;
            const finish = (keep) => {
                if (settled) return;
                settled = true;
                naming = null;
                const name = input.value.trim();
                if (keep && name && name !== value) void run(() => done(name));
                else void refresh();
            };
            input.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') finish(true);
                else if (event.key === 'Escape') finish(false);
            });
            input.addEventListener('blur', () => finish(true));
            setTimeout(() => { input.focus(); input.select(); });
            return input;
        }

        let popup = null;    // the open "…" menu and the button it belongs to
        function closeMenu() {
            if (!popup) return;
            popup.box.remove();
            popup.button.setAttribute('aria-expanded', 'false');
            popup = null;
        }
        document.addEventListener('pointerdown', (event) => {
            if (popup && !popup.box.contains(event.target) && !popup.button.contains(event.target)) closeMenu();
        });
        document.addEventListener('keydown', (event) => {
            if (!popup || event.key !== 'Escape') return;
            const { button } = popup;
            closeMenu();
            button.focus();
        });
        window.addEventListener('resize', closeMenu);
        list.parentElement.addEventListener('scroll', closeMenu);

        // The "…" button on a row; ``items`` are [label, run] pairs.
        function more(label, items) {
            const button = el('button', 'notes-more');
            button.type = 'button';
            button.title = label;
            button.setAttribute('aria-label', label);
            button.setAttribute('aria-haspopup', 'menu');
            button.setAttribute('aria-expanded', 'false');
            button.append(icon('more-horizontal'));
            button.addEventListener('click', () => {
                const again = popup && popup.button === button;
                closeMenu();
                if (again) return;
                const box = el('div', 'mu-menu');
                box.setAttribute('role', 'menu');
                items.forEach(([text, run]) => {
                    const item = el('button', 'mu-menu__item', text);
                    item.type = 'button';
                    item.setAttribute('role', 'menuitem');
                    item.addEventListener('click', () => { closeMenu(); run(); });
                    box.append(item);
                });
                document.body.append(box);
                const at = button.getBoundingClientRect();
                const below = at.bottom + 4 + box.offsetHeight < window.innerHeight;
                box.style.left = `${Math.max(8, at.right - box.offsetWidth)}px`;
                box.style.top = `${below ? at.bottom + 4 : at.top - box.offsetHeight - 4}px`;
                button.setAttribute('aria-expanded', 'true');
                popup = { box, button };
                box.firstElementChild.focus();
            });
            return button;
        }

        function noteRow(note, label) {
            const row = el('div', 'notes-row');
            row.append(noteItem(note, label), more(`Actions for ${label}`, [
                ['Copy reference', () => void copy(note.id)],
                ['Archive', () => void run(() => archive(note.id))],
                ['Delete', () => void run(() => remove(note.id))],
            ]));
            return row;
        }

        function newFolder(parent) {
            naming = { parent };
            if (parent) open.add(parent);
            remember();
            draw();
        }

        function folderRow(id) {
            const row = el('div', 'notes-folder');
            const isOpen = open.has(id);
            if (naming && naming.id === id) {
                row.append(nameInput(leafOf(id), (name) => move(id, join(parentOf(id), name), true)));
                return row;
            }
            const toggle = el('button', 'notes-item notes-folder__toggle');
            toggle.type = 'button';
            toggle.draggable = true;
            toggle.setAttribute('aria-expanded', String(isOpen));
            toggle.append(icon(isOpen ? 'chevron-down' : 'chevron-right'), icon('folder'), el('span', '', leafOf(id)));
            toggle.addEventListener('click', () => {
                if (!open.delete(id)) open.add(id);
                remember();
                draw();
            });
            toggle.addEventListener('dragstart', (event) => event.dataTransfer.setData(FOLDER, id));
            row.addEventListener('dragover', (event) => { if (accepts(event)) row.dataset.over = ''; });
            row.addEventListener('dragleave', () => delete row.dataset.over);
            row.addEventListener('drop', (event) => { delete row.dataset.over; drop(event, id); });
            row.append(toggle, more(`Actions for folder ${leafOf(id)}`, [
                ['New note here', () => { open.add(id); remember(); void create(false, id); }],
                ['New mind map here', () => { open.add(id); remember(); void create(true, id); }],
                ['New folder here', () => newFolder(id)],
                ['Rename', () => { naming = { id }; draw(); }],
                ['Archive', () => void run(() => archive(id, true))],
                ['Delete', () => void run(() => remove(id, true))],
            ]));
            return row;
        }

        function level(parent) {
            const rows = [];
            if (naming && naming.parent === parent) {
                rows.push(nameInput('', (name) => api('/folder', 'POST', { id: join(parent, name) })));
            }
            shown.folders.filter((id) => parentOf(id) === parent).forEach((id) => {
                rows.push(folderRow(id));
                if (open.has(id)) {
                    const inside = el('div', 'notes-children');
                    inside.append(...level(id));
                    if (!inside.childElementCount) inside.append(el('p', 'notes-none', 'Empty'));
                    rows.push(inside);
                }
            });
            shown.notes.filter((note) => parentOf(note.id) === parent)
                .forEach((note) => rows.push(noteRow(note, leafOf(note.id))));
            return rows;
        }

        // ``before`` holds the rows above the tree (drafts).
        function draw() {
            if (!shown) return;
            closeMenu();
            const { notes, query, before } = shown;
            const rows = query ? notes.map((note) => noteRow(note, note.id)) : level('');
            if (!rows.length) rows.push(el('p', 'notes-none', query ? 'Nothing matches.' : 'No notes yet.'));
            list.replaceChildren(...before, ...rows);
        }

        return {
            show(data, current) {
                // Open the folders above a note when it is first selected.
                if (current && current !== revealed) {
                    for (let id = parentOf(current); id; id = parentOf(id)) open.add(id);
                    remember();
                }
                revealed = current;
                shown = data;
                // A refresh must not throw away a half-typed folder name.
                // Nor close a menu that is open under the pointer.
                if (!popup && (!naming || !list.querySelector('.notes-tree__input'))) draw();
            },
            newFolder: () => newFolder(''),
        };
    };
})();
