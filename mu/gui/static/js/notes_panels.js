// The Notes page's side sheets: comments, page history and unused-file cleanup.
(function () {
    'use strict';

    window.MuNotePanels = function ({ api, toast, current, flush, reload, refresh }) {
        const el = (tag, className, text) => {
            const node = document.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        };
        const button = (label, run, variant = 'ghost') => {
            const node = el('button', 'w-btn', label);
            Object.assign(node, { type: 'button' });
            node.dataset.variant = variant;
            node.dataset.size = 'sm';
            node.addEventListener('click', () => void guard(run));
            return node;
        };
        const guard = async (run) => {
            try { await run(); } catch (error) { toast(error.message, 'danger'); }
        };
        const when = (at) => new Date(at * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        const who = (author) => (author === 'you' ? 'You' : 'Agent');
        const query = (params) => '?' + new URLSearchParams(params);
        const sheet = (title) => window.WashSheet.open({ title, float: true }).body;
        const meta = (author, at) => {
            const line = el('p', 'notes-meta', `${who(author)} \u00b7 ${when(at)}`);
            line.dataset.author = author;
            return line;
        };

        // ---- comments ----
        async function count() {
            const id = current();
            if (!id) return;
            const { comments } = await api('/comments' + query({ id }));
            if (id !== current()) return;
            const open = comments.filter((c) => !c.reply_to && !c.resolved).length;
            document.getElementById('notes-comments').textContent = open ? `Comments (${open})` : 'Comments';
        }

        async function comments(quote = '') {
            const id = current();
            const body = sheet('Comments');
            const draw = async () => {
                const { comments: all } = await api('/comments' + query({ id }));
                const post = async (text, extra) => {
                    await api('/comments', 'POST', { id, text, ...extra });
                    await draw();
                };
                const form = (placeholder, label, extra) => {
                    const box = el('form', 'notes-form');
                    const input = el('textarea', 'notes-form__input');
                    Object.assign(input, { placeholder, rows: 2, required: true, maxLength: 4000 });
                    input.setAttribute('aria-label', placeholder);
                    const send = button(label, () => box.requestSubmit(), 'primary');
                    box.addEventListener('submit', (event) => {
                        event.preventDefault();
                        if (input.value.trim()) void guard(() => post(input.value, extra));
                    });
                    box.append(input, send);
                    return box;
                };
                const entry = (item) => {
                    const node = el('div', 'notes-comment');
                    node.append(meta(item.author, item.at));
                    if (item.quote) node.append(el('blockquote', 'notes-quote', item.quote));
                    node.append(el('p', 'notes-comment__text', item.text));
                    return node;
                };
                const threads = all.filter((c) => !c.reply_to).sort((a, b) => a.resolved - b.resolved || b.at - a.at);
                const rows = threads.map((item) => {
                    const thread = el('article', 'notes-thread');
                    thread.toggleAttribute('data-resolved', item.resolved);
                    thread.append(entry(item), ...all.filter((c) => c.reply_to === item.id).map(entry));
                    const actions = el('div', 'notes-actions');
                    const reply = form('Reply', 'Reply', { reply_to: item.id });
                    reply.hidden = true;
                    actions.append(
                        button('Reply', () => { reply.hidden = false; reply.querySelector('textarea').focus(); }),
                        button(item.resolved ? 'Reopen' : 'Resolve', async () => {
                            await api('/comments/resolve', 'POST', { id, comment: item.id, resolved: !item.resolved });
                            await draw();
                        }),
                        button('Delete', async () => {
                            await api('/comments' + query({ id, comment: item.id }), 'DELETE');
                            await draw();
                        }),
                    );
                    thread.append(actions, reply);
                    return thread;
                });
                const start = form(quote ? 'Comment on the selection' : 'Add a comment', 'Comment', { quote });
                if (quote) start.prepend(el('blockquote', 'notes-quote', quote));
                quote = '';
                body.replaceChildren(start, ...(rows.length ? rows : [el('p', 'notes-meta', 'No comments yet.')]));
                await count();
            };
            await draw();
        }

        // ---- history ----
        async function history() {
            await flush();
            const id = current();
            const body = sheet('Page history');
            const { versions } = await api('/history' + query({ id }));
            const rows = versions.map((version, index) => {
                const entry = el('details', 'notes-version');
                const head = el('summary');
                head.append(meta(version.author, version.at),
                    el('span', '', version.summary || (index ? 'Edited' : 'Latest edit')));
                const inside = el('div');
                entry.append(head, inside);
                entry.addEventListener('toggle', () => {
                    if (!entry.open || inside.childElementCount) return;
                    void guard(async () => {
                        const full = await api('/version' + query({ id, version: version.version }));
                        const diff = el('div');
                        diff.append(window.renderDiff(full.diff));
                        inside.replaceChildren(diff);
                        if (index) {
                            inside.append(button('Restore this version', async () => {
                                await api('/restore', 'POST', { id, version: version.version });
                                window.WashSheet.close();
                                await reload(id);
                                toast('Restored. The earlier text is still in history.', 'ok');
                            }, 'primary'));
                        }
                    });
                });
                return entry;
            });
            body.replaceChildren(...(rows.length ? rows
                : [el('p', 'notes-meta', 'History starts with the next change.')]));
        }

        // ---- unused files ----
        async function archived() {
            const body = sheet('Archive');
            const draw = async () => {
                const { notes } = await api('/archive');
                if (!notes.length) {
                    body.replaceChildren(el('p', 'notes-meta', 'Nothing archived. Archive a note to keep it out of the list, search and agents\u2019 reach.'));
                    return;
                }
                body.replaceChildren(...notes.map((note) => {
                    const row = el('div', 'notes-version');
                    const actions = el('div', 'notes-version__actions');
                    const text = el('pre', 'notes-archived');
                    const view = el('details');
                    view.append(el('summary', '', note.id.replace(/\.canvas$/, '')), text);
                    view.addEventListener('toggle', () => void guard(async () => {
                        if (view.open) text.textContent = (await api('/archive/doc' + query({ id: note.id }))).preview;
                    }));
                    actions.append(
                        button('Restore', async () => {
                            const { id } = await api('/archive/restore', 'POST', { id: note.id });
                            toast(`Restored ${id}`, 'ok');
                            await refresh();
                            await draw();
                        }, 'primary'),
                        button('Delete', async () => {
                            const ok = await window.WashConfirm({
                                title: 'Delete archived note', message: `\u201c${note.id}\u201d will be deleted from disk.`,
                                confirmLabel: 'Delete note', tone: 'danger',
                            });
                            if (!ok) return;
                            await api('/archive' + query({ id: note.id }), 'DELETE');
                            await draw();
                        }));
                    row.append(view, actions);
                    return row;
                }));
            };
            await draw();
        }

        async function cleanup() {
            await flush();
            const body = sheet('Unused files');
            const { files } = await api('/files/unused');
            if (!files.length) {
                body.replaceChildren(el('p', 'notes-meta', 'Every stored file is in use. Files added in the last 10 minutes are skipped.'));
                return;
            }
            const boxes = [];
            const rows = files.map((file) => {
                const row = el('label', 'notes-file');
                const box = el('input');
                // Deleting a file that an old version shows would break that version: opt in.
                Object.assign(box, { type: 'checkbox', value: file.name, checked: !file.history });
                boxes.push(box);
                const link = el('a', '', file.name);
                Object.assign(link, { href: '/api/notes/media/' + encodeURIComponent(file.name), target: '_blank', rel: 'noopener' });
                const size = file.size < 1e6 ? `${Math.ceil(file.size / 1e3)} KB` : `${(file.size / 1e6).toFixed(1)} MB`;
                row.append(box, link, el('span', 'notes-meta', file.history ? `${size} \u00b7 used by page history` : size));
                return row;
            });
            const remove = button('Delete selected', async () => {
                const names = boxes.filter((b) => b.checked).map((b) => b.value);
                if (!names.length) return;
                const { removed } = await api('/files/cleanup', 'POST', { names });
                toast(`Deleted ${removed} file${removed === 1 ? '' : 's'}`, 'ok');
                await cleanup();
            }, 'primary');
            body.replaceChildren(el('p', 'notes-meta', 'No page or pending draft shows these files.'), ...rows, remove);
        }

        return {
            count: () => void guard(count),
            comments: (quote) => void guard(() => comments(quote)),
            history: () => void guard(history),
            cleanup: () => void guard(cleanup),
            archived: () => void guard(archived),
            close: () => { if (window.WashSheet?.isOpen()) window.WashSheet.close(); },
        };
    };
})();
