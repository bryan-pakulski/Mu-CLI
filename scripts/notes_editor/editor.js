// The Notes page editor: WYSIWYG over plain Markdown. `npm run build` bundles this to
// mu/gui/static/vendor/notes-editor.min.js, which exposes window.MuEditor.
import { Editor, Extension, Node, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import Highlight from '@tiptap/extension-highlight';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import Suggestion from '@tiptap/suggestion';
import { Plugin, PluginKey, NodeSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

export const kindOf = (src) => {
    const ext = (src.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp'].includes(ext)) return 'image';
    if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) return 'video';
    if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return 'audio';
    if (ext === 'pdf') return 'pdf';
    return src.startsWith('/api/notes/media/') ? 'file' : 'image';
};

/** The element that shows an embedded file. */
export function mediaElement(src, name) {
    const kind = kindOf(src);
    if (kind === 'image') return Object.assign(el('img'), { src, alt: name, draggable: false });
    if (kind === 'video') return Object.assign(el('video'), { src, controls: true, preload: 'metadata' });
    if (kind === 'audio') return Object.assign(el('audio'), { src, controls: true, preload: 'metadata' });
    if (kind === 'pdf') return Object.assign(el('iframe'), { src, title: name });
    return Object.assign(el('a', 'mu-file', name || src), { href: src, download: '' });
}

// ![name|width](src): images, video, audio, PDF and files, resizable by their corner.
const Media = Node.create({
    name: 'image',
    group: 'inline',
    inline: true,
    atom: true,
    draggable: true,
    addAttributes: () => ({ src: { default: '' }, alt: { default: '' }, title: { default: null }, width: { default: null } }),
    parseHTML: () => [{ tag: 'img[src]' }],
    renderHTML: ({ HTMLAttributes }) => ['img', mergeAttributes(HTMLAttributes)],
    markdownTokenName: 'image',
    parseMarkdown: (token, helpers) => {
        const sized = /^(.*?)\|(\d+)$/.exec(token.text || '');
        return helpers.createNode('image', {
            src: token.href, title: token.title || null,
            alt: sized ? sized[1] : token.text || '', width: sized ? Number(sized[2]) : null,
        });
    },
    renderMarkdown: (node) => {
        const { src, alt, title, width } = node.attrs;
        const label = `${(alt || '').replace(/\\+$/, '')}${width ? `|${width}` : ''}`;
        return `![${label}](${src.replace(/ /g, '%20')}${title ? ` "${title}"` : ''})`;
    },
    addNodeView() {
        return ({ node, editor, getPos }) => {
            let current = node;
            const dom = el('span', 'mu-media');
            const grip = el('span', 'mu-media__grip');
            grip.title = 'Drag to resize';
            const paint = () => {
                dom.dataset.kind = kindOf(current.attrs.src);
                dom.style.width = current.attrs.width ? `${current.attrs.width}px` : '';
                dom.replaceChildren(mediaElement(current.attrs.src, current.attrs.alt), grip);
            };
            grip.addEventListener('pointerdown', (event) => {
                if (!editor.isEditable) return;
                event.preventDefault();
                event.stopPropagation();
                const from = dom.getBoundingClientRect().width;
                const startX = event.clientX;
                const limit = editor.view.dom.clientWidth;
                let width = from;
                const move = (e) => {
                    width = Math.round(Math.min(limit, Math.max(80, from + e.clientX - startX)));
                    dom.style.width = `${width}px`;
                };
                const up = () => {
                    window.removeEventListener('pointermove', move);
                    window.removeEventListener('pointerup', up);
                    editor.view.dispatch(editor.state.tr.setNodeMarkup(getPos(), null, { ...current.attrs, width }));
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', up);
            });
            paint();
            return {
                dom,
                stopEvent: (event) => event.target === grip || !!event.target.closest?.('video, audio'),
                ignoreMutation: () => true,
                update(next) {
                    if (next.type.name !== 'image') return false;
                    const same = next.attrs.src === current.attrs.src;
                    current = next;
                    if (same) dom.style.width = next.attrs.width ? `${next.attrs.width}px` : '';
                    else paint();
                    return true;
                },
            };
        };
    },
});

// [[note]], [[note|label]] and @[[note]].
const LINK = /^(@?)\[\[([^[\]\n|]+)(?:\|([^[\]\n]*))?\]\]/;
const WikiLink = Node.create({
    name: 'wikiLink',
    group: 'inline',
    inline: true,
    atom: true,
    addAttributes: () => ({ target: { default: '' }, label: { default: null }, mention: { default: false } }),
    parseHTML: () => [{ tag: 'a[data-wiki]' }],
    renderHTML: ({ node }) => ['a', { 'data-wiki': node.attrs.target, class: 'mu-wiki' },
        `${node.attrs.mention ? '@' : ''}${node.attrs.label || node.attrs.target}`],
    markdownTokenizer: {
        name: 'wikiLink',
        level: 'inline',
        start: (src) => src.search(/@?\[\[/),
        tokenize(src) {
            const match = LINK.exec(src);
            return match ? { type: 'wikiLink', raw: match[0], mention: !!match[1], target: match[2], label: match[3] || null } : undefined;
        },
    },
    parseMarkdown: (token, helpers) => helpers.createNode('wikiLink', { target: token.target, label: token.label, mention: token.mention }),
    renderMarkdown: (node) => `${node.attrs.mention ? '@' : ''}[[${node.attrs.target}${node.attrs.label ? `|${node.attrs.label}` : ''}]]`,
});

// "> [!note]" quotes render as titled panels; the marker shows only while the caret is in it.
const Callouts = Extension.create({
    name: 'callouts',
    addProseMirrorPlugins: () => [new Plugin({
        props: {
            decorations(state) {
                const found = [];
                state.doc.descendants((node, pos) => {
                    if (node.type.name !== 'blockquote') return;
                    const marker = /^\[!(note|info|tip|warning|danger)\][ \t]*/i.exec(node.firstChild?.textContent || '');
                    if (!marker) return;
                    const kind = marker[1].toLowerCase();
                    found.push(Decoration.node(pos, pos + node.nodeSize,
                        { 'data-callout': kind, 'data-title': kind[0].toUpperCase() + kind.slice(1) }));
                    const from = pos + 2;
                    const to = from + marker[0].length;
                    const at = state.selection.from;
                    if (at < from || at >= to) found.push(Decoration.inline(from, to, { class: 'mu-callout-marker' }));
                });
                return DecorationSet.create(state.doc, found);
            },
        },
    })],
});

// A grip beside the hovered block; dragging it moves the block.
const BlockHandle = Extension.create({
    name: 'blockHandle',
    addProseMirrorPlugins() {
        return [new Plugin({
            view(view) {
                const host = view.dom.parentElement;
                const grip = el('button', 'mu-grip', '⠿');
                Object.assign(grip, { type: 'button', draggable: true, hidden: true, title: 'Drag to move' });
                grip.setAttribute('aria-label', 'Move block');
                host.append(grip);
                let pos = null;
                const move = (event) => {
                    if (!view.editable) return;
                    const blocks = [...view.dom.children];
                    const index = blocks.findIndex((block) => {
                        const box = block.getBoundingClientRect();
                        return event.clientY >= box.top && event.clientY <= box.bottom;
                    });
                    if (index < 0 || index >= view.state.doc.childCount) return;
                    pos = 0;
                    for (let i = 0; i < index; i += 1) pos += view.state.doc.child(i).nodeSize;
                    grip.hidden = false;
                    grip.style.top = `${blocks[index].offsetTop}px`;
                };
                grip.addEventListener('dragstart', (event) => {
                    const selection = NodeSelection.create(view.state.doc, pos);
                    view.dispatch(view.state.tr.setSelection(selection));
                    view.dragging = { slice: selection.content(), move: true };
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', ' ');
                    event.dataTransfer.setDragImage(view.nodeDOM(pos), 0, 0);
                });
                host.addEventListener('mousemove', move);
                return {
                    update: (next, previous) => { if (!next.state.doc.eq(previous.doc)) grip.hidden = true; },
                    destroy: () => { host.removeEventListener('mousemove', move); grip.remove(); },
                };
            },
        })];
    },
});

function popup(command) {
    let box = null;
    let props = null;
    let index = 0;
    const paint = () => {
        box.replaceChildren(...props.items.map((item, i) => {
            const row = el('button', 'mu-menu__item', item.title);
            row.type = 'button';
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(i === index));
            row.addEventListener('mousedown', (event) => { event.preventDefault(); props.command(item); });
            return row;
        }));
        box.hidden = !props.items.length;
        const at = props.clientRect?.();
        if (!at) return;
        box.style.left = `${Math.min(at.left, window.innerWidth - 260)}px`;
        const below = at.bottom + 6 + box.offsetHeight < window.innerHeight;
        box.style.top = `${below ? at.bottom + 6 : at.top - box.offsetHeight - 6}px`;
        box.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    };
    return {
        ...command,
        render: () => ({
            onStart(next) {
                props = next;
                index = 0;
                box = el('div', 'mu-menu');
                box.setAttribute('role', 'listbox');
                document.body.append(box);
                paint();
            },
            onUpdate(next) { props = next; index = 0; paint(); },
            onKeyDown({ event }) {
                if (!box || box.hidden) return false;
                const count = props.items.length;
                const pressed = event.key;
                if (pressed === 'ArrowDown') index = (index + 1) % count;
                else if (pressed === 'ArrowUp') index = (index + count - 1) % count;
                else if (pressed === 'Enter' || pressed === 'Tab') { props.command(props.items[index]); return true; }
                else if (pressed === 'Escape') { box.hidden = true; return true; }
                else return false;
                paint();
                return true;
            },
            onExit() { box?.remove(); box = null; },
        }),
    };
}

const chain = (editor) => editor.chain().focus();
const BLOCKS = [
    { title: 'Text', run: (e) => chain(e).setParagraph().run() },
    { title: 'Heading 1', run: (e) => chain(e).setHeading({ level: 1 }).run() },
    { title: 'Heading 2', run: (e) => chain(e).setHeading({ level: 2 }).run() },
    { title: 'Heading 3', run: (e) => chain(e).setHeading({ level: 3 }).run() },
    { title: 'Bulleted list', run: (e) => chain(e).toggleBulletList().run() },
    { title: 'Numbered list', run: (e) => chain(e).toggleOrderedList().run() },
    { title: 'Checklist', run: (e) => chain(e).toggleTaskList().run() },
    { title: 'Table', run: (e) => chain(e).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
    { title: 'Quote', run: (e) => chain(e).toggleBlockquote().run() },
    ...['note', 'tip', 'warning', 'danger'].map((kind) => ({
        title: `Callout: ${kind}`,
        run: (e) => chain(e).insertContent({ type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: `[!${kind}] ` }] }] }).run(),
    })),
    { title: 'Code block', run: (e) => chain(e).toggleCodeBlock().run() },
    { title: 'Divider', run: (e) => chain(e).setHorizontalRule().run() },
    { title: 'Image, video or file', run: (e, options) => options.pick() },
    { title: 'Link to a note', run: (e) => chain(e).insertContent('[[').run() },
];

const Menus = Extension.create({
    name: 'menus',
    addOptions: () => ({ notes: async () => [], pick: () => {} }),
    addProseMirrorPlugins() {
        const { editor, options } = this;
        return [
            Suggestion(popup({
                editor,
                pluginKey: new PluginKey('slash'),
                char: '/',
                items: ({ query }) => BLOCKS.filter((b) => b.title.toLowerCase().includes(query.toLowerCase())),
                command: ({ editor: e, range, props }) => { e.chain().focus().deleteRange(range).run(); props.run(e, options); },
            })),
            Suggestion(popup({
                editor,
                pluginKey: new PluginKey('wiki'),
                char: '[[',
                allowSpaces: true,
                allowedPrefixes: null,
                items: async ({ query }) => (await options.notes(query)).slice(0, 8).map((id) => ({ title: id })),
                command: ({ editor: e, range, props }) => e.chain().focus()
                    .insertContentAt(range, [{ type: 'wikiLink', attrs: { target: props.title } }, { type: 'text', text: ' ' }]).run(),
            })),
        ];
    },
});

const TOOLS = [
    ['B', 'Bold', (e) => chain(e).toggleBold().run(), 'bold'],
    ['I', 'Italic', (e) => chain(e).toggleItalic().run(), 'italic'],
    ['S', 'Strikethrough', (e) => chain(e).toggleStrike().run(), 'strike'],
    ['<>', 'Code', (e) => chain(e).toggleCode().run(), 'code'],
    ['Mark', 'Highlight', (e) => chain(e).toggleHighlight().run(), 'highlight'],
    ['Link', 'Web link', (e) => {
        const href = window.prompt('Link address', e.getAttributes('link').href || 'https://');
        if (href === null) return;
        if (!href) chain(e).unsetLink().run();
        else if (e.state.selection.empty) chain(e).insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run();
        else chain(e).setLink({ href }).run();
    }, 'link'],
    null,
    ['H1', 'Heading 1', (e) => chain(e).toggleHeading({ level: 1 }).run(), ['heading', { level: 1 }]],
    ['H2', 'Heading 2', (e) => chain(e).toggleHeading({ level: 2 }).run(), ['heading', { level: 2 }]],
    ['• List', 'Bulleted list', (e) => chain(e).toggleBulletList().run(), 'bulletList'],
    ['1. List', 'Numbered list', (e) => chain(e).toggleOrderedList().run(), 'orderedList'],
    ['☑', 'Checklist', (e) => chain(e).toggleTaskList().run(), 'taskList'],
    ['❝', 'Quote', (e) => chain(e).toggleBlockquote().run(), 'blockquote'],
    ['Table', 'Insert table', (e) => chain(e).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()],
    ['Media', 'Insert image, video or file', (e, options) => options.pick()],
];
const TABLE_TOOLS = [
    ['+ Row', 'addRowAfter'], ['+ Column', 'addColumnAfter'], ['− Row', 'deleteRow'],
    ['− Column', 'deleteColumn'], ['Delete table', 'deleteTable'],
];

function toolbar(editor, host, options) {
    const button = (label, title, run) => {
        const b = el('button', 'mu-tool', label);
        b.type = 'button';
        b.title = title;
        b.addEventListener('mousedown', (event) => event.preventDefault());
        b.addEventListener('click', run);
        return b;
    };
    const active = [];
    const table = el('span', 'mu-tools__table');
    TABLE_TOOLS.forEach(([label, command]) => table.append(button(label, label, () => chain(editor)[command]().run())));
    host.replaceChildren(...TOOLS.map((tool) => {
        if (!tool) return el('span', 'mu-tools__rule');
        const [label, title, run, mark] = tool;
        const b = button(label, title, () => run(editor, options));
        if (mark) active.push([b, [mark].flat()]);
        return b;
    }), table);
    const paint = () => {
        active.forEach(([b, args]) => b.setAttribute('aria-pressed', String(editor.isActive(...args))));
        table.hidden = !editor.isActive('table');
    };
    editor.on('transaction', paint);
    paint();
}

// Text the visual editor must not lose: words, addresses and markers, whatever their spacing.
const essence = (markdown) => markdown
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&[a-z]+;|&#\d+;/gi, '')
    .replace(/\\(?=[^\w\s])/g, '')
    .replace(/[^\p{L}\p{N}<>!^%$]/gu, '');

export function create({ element, toolbar: bar, editable = true, upload, notes, navigate, onChange }) {
    const picker = el('input');
    Object.assign(picker, { type: 'file', multiple: true, hidden: true });
    element.append(picker);
    let front = '';
    let editor = null;

    // Each file shows as a placeholder link at once; the host uploads it and calls settle().
    function insertFiles(files, at) {
        for (const file of files) {
            const href = `#upload-${Math.random().toString(36).slice(2, 10)}`;
            const text = `Uploading ${(file.name || 'file').replace(/[[\]|]/g, ' ')}\u2026`;
            const target = Math.min(at ?? editor.state.selection.from, editor.state.doc.content.size);
            // One linked text node: insertContentAt and autolink would trim the mark.
            editor.chain().focus().command(({ tr, state }) => {
                const link = state.schema.marks.link.create({ href });
                tr.replaceWith(target, target, [state.schema.text(text, [link]), state.schema.text(' ')]);
                at = tr.mapping.map(target, 1);
                tr.setMeta('preventAutolink', true);
                return true;
            }).run();
            void upload(file, href);
        }
    }
    /** Swap a placeholder for the stored file, or drop it. False if it is not on this page. */
    function settle(href, attrs) {
        let from = null;
        let to = null;
        editor.state.doc.descendants((node, pos) => {
            if (!node.marks.some((mark) => mark.type.name === 'link' && mark.attrs.href === href)) return;
            from ??= pos;
            to = pos + node.nodeSize;
        });
        if (from === null) return false;
        const tr = attrs
            ? editor.state.tr.replaceWith(from, to, editor.schema.nodes.image.create(attrs))
            : editor.state.tr.delete(from, to);
        editor.view.dispatch(tr.setMeta('addToHistory', false));
        return true;
    }
    const options = { notes, pick: () => picker.click() };
    picker.addEventListener('change', () => { void insertFiles([...picker.files]); picker.value = ''; });

    editor = new Editor({
        element,
        editable,
        extensions: [
            StarterKit.configure({ link: { openOnClick: false }, underline: false, dropcursor: { width: 2, class: 'mu-dropcursor' } }),
            TableKit, TaskList, TaskItem.configure({ nested: true }), Highlight,
            Placeholder.configure({ placeholder: 'Write, or type / for blocks. Drop images and files anywhere.' }),
            Markdown.configure({ markedOptions: { gfm: true } }),
            Media, WikiLink, Callouts,
            ...(editable ? [BlockHandle, Menus.configure(options)] : []),
        ],
        editorProps: {
            attributes: { class: 'mu-prose', 'aria-label': 'Note' },
            handlePaste(view, event) {
                const files = [...(event.clipboardData?.files || [])];
                if (!files.length) return false;
                void insertFiles(files);
                return true;
            },
            handleDrop(view, event) {
                const note = event.dataTransfer?.getData('application/x-mu-note');
                if (note) {
                    event.preventDefault();
                    const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from;
                    editor.chain().focus().insertContentAt(at, { type: 'wikiLink', attrs: { target: note } }).run();
                    return true;
                }
                const files = [...(event.dataTransfer?.files || [])];
                if (!files.length) return false;
                event.preventDefault();
                void insertFiles(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
                return true;
            },
            handleClick(view, pos, event) {
                const link = event.target.closest?.('a[data-wiki], a[href]');
                if (!link) return false;
                if (link.dataset.wiki) { navigate(link.dataset.wiki); return true; }
                if (editable && !(event.ctrlKey || event.metaKey)) return false;
                window.open(link.href, '_blank', 'noopener');
                return true;
            },
        },
        onUpdate: () => onChange?.(),
    });
    if (bar) toolbar(editor, bar, options);

    // The stock serializer escapes every _ * [ ] ~ and turns & < > into entities. Escape only
    // what would be read back as markup, so saved notes stay the text the author typed.
    editor.markdown.encodeTextForMarkdown = (text, node, parent) => {
        const code = parent?.type === 'codeBlock' || (node.marks || []).some((m) => (m.type || m) === 'code');
        if (code) return text;
        return text
            .replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\')
            .replace(/[`*]/g, '\\$&')
            .replace(/~~/g, '\\~\\~')
            .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_')
            .replace(/\](?=[([])/g, '\\]')
            .replace(/&(?=#?\w+;)/g, '&amp;')
            .replace(/<(?=[A-Za-z/!?])/g, '&lt;');
    };
    const clean = (markdown) => markdown.replace(/\\\[!(note|info|tip|warning|danger)\\\]/gi, '[!$1]');
    const edges = (markdown) => markdown.replace(/^\n+|\n+$/g, '');
    const canonical = () => front + clean(editor.getMarkdown());
    const tidied = (node) => edges(clean(editor.markdown.serialize({ type: 'doc', content: [node] })));
    let originals = new Map();   // tidy form of a block -> the blocks as written
    let tail = '';

    function remember(body) {
        const blocks = [];
        for (const token of editor.markdown.instance.lexer(body)) {
            if (token.type === 'space') {
                if (blocks.length) blocks[blocks.length - 1].gap += token.raw;
                continue;
            }
            const text = token.raw.replace(/\n+$/, '');
            blocks.push({ text, gap: token.raw.slice(text.length), next: null });
        }
        originals = new Map();
        blocks.forEach((block, i) => {
            block.next = blocks[i + 1] || null;
            const form = edges(clean(editor.markdown.serialize(editor.markdown.parse(block.text))));
            originals.set(form, [...(originals.get(form) || []), block]);
        });
        tail = /\n*$/.exec(body)[0];
    }

    function get() {
        const seen = new Map();
        let out = '';
        let previous = null;
        for (const node of editor.getJSON().content || []) {
            const form = tidied(node);
            if (!form) continue;
            const nth = seen.get(form) || 0;
            seen.set(form, nth + 1);
            const block = originals.get(form)?.[nth] || null;
            const gap = previous && previous.next === block && previous.gap.length > 1 ? previous.gap : '\n\n';
            out += (out ? gap : '') + (block ? block.text : form);
            previous = block;
        }
        return front + out + tail;
    }

    function set(markdown) {
        const match = /^---\n[\s\S]*?\n---\n+/.exec(markdown);
        front = match ? match[0] : '';
        const body = markdown.slice(front.length);
        editor.commands.setContent(body, { contentType: 'markdown', emitUpdate: false });
        remember(body);
        return essence(canonical()) === essence(markdown);
    }

    return {
        /** Show Markdown. Returns false when editing it here would drop something. */
        set,
        get,
        /** The whole document in one consistent style, or null if that would drop something. */
        // Blank runs collapse to one line, except inside fenced code.
        tidy: (markdown) => (set(markdown)
            ? canonical().replace(/(```[\s\S]*?```)|\n{3,}/g, (_, code) => code || '\n\n') : null),
        insertFiles,
        settle,
        focus: () => editor.commands.focus(),
        destroy: () => editor.destroy(),
    };
}

window.MuEditor = { create, mediaElement, kindOf };
