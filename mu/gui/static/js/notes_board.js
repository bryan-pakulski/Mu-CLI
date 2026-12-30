// The infinite whiteboard behind a .canvas file (JSON Canvas): text, media, note and
// link cards, frames, and the lines between them.
(function () {
    'use strict';
    const MEDIA_DIR = '.media/';
    const MEDIA_URL = '/api/notes/media/';
    const SIDES = ['top', 'right', 'bottom', 'left'];
    const COLORS = ['1', '2', '3', '4', '5', '6'];
    const CLIP = 'muCanvas';
    const newId = () => Math.random().toString(36).slice(2, 10);

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }
    const svg = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag);

    window.MuBoard = function (host, { onChange, upload, toast, renderMarkdown, readNote, noteHref }) {
        const frame = host.querySelector('[data-board-view]');
        const world = host.querySelector('[data-board-world]');
        const lines = host.querySelector('[data-board-edges]');
        const marquee = host.querySelector('[data-board-marquee]');
        const zoomLabel = host.querySelector('[data-board="zoom-reset"]');
        const picker = host.querySelector('input[type="file"]');
        let map = { nodes: [], edges: [] };
        let view = { x: 0, y: 0, zoom: 1 };
        let selected = new Set();   // ids of cards, frames and lines
        let past = [];
        let future = [];
        let present = '';
        let space = false;

        const nodeById = (id) => map.nodes.find((n) => n.id === id);
        const cardOf = (id) => world.querySelector(`[data-id="${CSS.escape(id)}"]`);
        const size = (n) => ({ w: n.width || 200, h: (cardOf(n.id) || {}).offsetHeight || n.height || 64 });
        const picked = () => map.nodes.filter((n) => selected.has(n.id));

        // ---- history ----
        function commit() {
            const next = JSON.stringify(map);
            if (next === present) return;
            past.push(present);
            if (past.length > 200) past.shift();
            present = next;
            future = [];
            onChange();
            paint();
        }

        function travel(from, to) {
            if (!from.length) return;
            to.push(present);
            present = from.pop();
            map = JSON.parse(present);
            selected = new Set();
            onChange();
            render();
        }

        // ---- drawing ----
        // Branches off a root card take their own colour unless the card has one.
        function tones() {
            const tone = new Map();
            const targets = new Set(map.edges.map((e) => e.toNode));
            const roots = map.nodes.filter((n) => n.type !== 'group' && !targets.has(n.id)).map((n) => n.id);
            const queue = [...roots];
            const seen = new Set(roots);
            let next = 0;
            while (queue.length) {
                const from = queue.shift();
                map.edges.filter((e) => e.fromNode === from && !seen.has(e.toNode)).forEach((e) => {
                    seen.add(e.toNode);
                    tone.set(e.toNode, roots.includes(from) ? String(next++ % 5 + 1) : tone.get(from));
                    queue.push(e.toNode);
                });
            }
            return { tone, roots: new Set(roots.filter((id) => map.edges.some((e) => e.fromNode === id))) };
        }

        function fill(body, node) {
            if (node.type === 'group') {
                body.append(el('span', 'board-frame__label', node.label || 'Frame'));
            } else if (node.type === 'file' && node.file.startsWith(MEDIA_DIR)) {
                const name = node.file.slice(MEDIA_DIR.length);
                body.append(window.MuEditor.mediaElement(MEDIA_URL + encodeURIComponent(name), name));
            } else if (node.type === 'file') {
                const id = node.file.replace(/\.md$/, '');
                const link = el('a', 'board-note__title', id.replace(/\.canvas$/, ''));
                link.href = noteHref(id);
                const text = el('div', 'board-note__text w-markdown');
                body.append(link, text);
                if (!id.endsWith('.canvas')) {
                    readNote(id).then((note) => renderMarkdown(text, note.content.slice(0, 1200)))
                        .catch(() => { text.textContent = 'This note no longer exists.'; });
                }
            } else if (node.type === 'link') {
                const link = el('a', '', node.url);
                if (/^https?:/i.test(node.url)) Object.assign(link, { href: node.url, target: '_blank', rel: 'noopener' });
                body.append(link);
            } else {
                const text = el('div', 'board-card__text');
                renderMarkdown(text, node.text || '');
                body.append(text);
            }
        }

        function place(card, node) {
            Object.assign(card.style, { left: node.x + 'px', top: node.y + 'px', width: (node.width || 200) + 'px' });
            // Text cards grow with their words; everything else keeps the size it was given.
            const fixed = node.type !== 'text';
            card.style.height = fixed ? (node.height || 120) + 'px' : '';
            card.style.minHeight = fixed ? '' : (node.height || 64) + 'px';
        }

        function render() {
            const { tone, roots } = tones();
            world.querySelectorAll('[data-id]').forEach((card) => card.remove());
            const ordered = [...map.nodes].sort((a, b) => (b.type === 'group') - (a.type === 'group'));
            ordered.forEach((node) => {
                const group = node.type === 'group';
                const media = node.type === 'file' && node.file.startsWith(MEDIA_DIR);
                const card = el('div', group ? 'board-frame' : 'board-card');
                card.dataset.id = node.id;
                card.dataset.type = media ? 'media' : node.type;
                const colour = node.color || tone.get(node.id);
                if (colour) card.dataset.tone = colour;
                if (roots.has(node.id) && !node.color) card.dataset.root = '';
                place(card, node);
                const body = el('div', 'board-card__body');
                fill(body, node);
                card.append(body);
                if (!group) SIDES.forEach((side) => {
                    const dot = el('span', 'board-dot');
                    dot.dataset.side = side;
                    dot.title = 'Drag to connect';
                    card.append(dot);
                });
                const handle = el('span', 'board-resize');
                handle.title = 'Drag to resize';
                card.append(handle);
                world.append(card);
            });
            move();
            paint();
        }

        function paint() {
            world.querySelectorAll('[data-id]').forEach((card) => {
                card.toggleAttribute('data-selected', selected.has(card.dataset.id));
            });
            drawLines();
            const any = selected.size > 0;
            host.querySelector('[data-board="remove"]').disabled = !any;
            host.querySelector('[data-board="branch"]').disabled = picked().length !== 1;
            host.querySelector('[data-board="colors"]').hidden = !any;
            host.querySelector('[data-board="undo"]').disabled = !past.length;
            host.querySelector('[data-board="redo"]').disabled = !future.length;
        }

        function curve(a, b) {
            const dx = b.x + b.w / 2 - a.x - a.w / 2;
            const dy = b.y + b.h / 2 - a.y - a.h / 2;
            if (Math.abs(dx) > (a.w + b.w) / 2) {
                const x1 = dx > 0 ? a.x + a.w : a.x;
                const x2 = dx > 0 ? b.x : b.x + b.w;
                const y1 = a.y + a.h / 2;
                const y2 = b.y + b.h / 2;
                const mid = (x1 + x2) / 2;
                return { d: `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`, x: mid, y: (y1 + y2) / 2 };
            }
            const x1 = a.x + a.w / 2;
            const x2 = b.x + b.w / 2;
            const y1 = dy > 0 ? a.y + a.h : a.y;
            const y2 = dy > 0 ? b.y : b.y + b.h;
            const mid = (y1 + y2) / 2;
            return { d: `M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`, x: (x1 + x2) / 2, y: mid };
        }
        const rectOf = (n) => ({ x: n.x, y: n.y, ...size(n) });

        function drawLines(pending) {
            const { tone } = tones();
            const drawn = map.edges.flatMap((edge) => {
                const from = nodeById(edge.fromNode);
                const to = nodeById(edge.toNode);
                if (!from || !to) return [];
                const shape = curve(rectOf(from), rectOf(to));
                const path = svg('path');
                path.setAttribute('d', shape.d);
                path.dataset.edge = edge.id;
                const colour = edge.color || to.color || tone.get(edge.toNode);
                if (colour) path.dataset.tone = colour;
                if (selected.has(edge.id)) path.dataset.selected = '';
                if (!edge.label) return [path];
                const label = svg('text');
                label.setAttribute('x', shape.x);
                label.setAttribute('y', shape.y - 6);
                label.dataset.edge = edge.id;
                label.textContent = edge.label;
                return [path, label];
            });
            if (pending) {
                const path = svg('path');
                path.setAttribute('d', curve(pending.from, { ...pending.to, w: 0, h: 0 }).d);
                path.dataset.pending = '';
                drawn.push(path);
            }
            lines.replaceChildren(...drawn);
        }

        // ---- viewport ----
        function move() {
            world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
            frame.style.backgroundPosition = `${view.x}px ${view.y}px`;
            frame.style.backgroundSize = `${24 * view.zoom}px ${24 * view.zoom}px`;
            zoomLabel.textContent = `${Math.round(view.zoom * 100)}%`;
        }

        function toMap(clientX, clientY) {
            const box = frame.getBoundingClientRect();
            return { x: (clientX - box.left - view.x) / view.zoom, y: (clientY - box.top - view.y) / view.zoom };
        }

        function centre() {
            const box = frame.getBoundingClientRect();
            return toMap(box.left + box.width / 2, box.top + box.height / 2);
        }

        function zoomTo(value, clientX, clientY) {
            const box = frame.getBoundingClientRect();
            const x = clientX ?? box.left + box.width / 2;
            const y = clientY ?? box.top + box.height / 2;
            const at = toMap(x, y);
            const zoom = Math.max(0.1, Math.min(4, value));
            view = { zoom, x: view.x + at.x * (view.zoom - zoom), y: view.y + at.y * (view.zoom - zoom) };
            move();
        }

        function fit() {
            const box = frame.getBoundingClientRect();
            const rects = map.nodes.map(rectOf);
            if (!rects.length) {
                view = { zoom: 1, x: box.width / 2, y: box.height / 2 };
                return move();
            }
            const left = Math.min(...rects.map((r) => r.x));
            const top = Math.min(...rects.map((r) => r.y));
            const width = Math.max(...rects.map((r) => r.x + r.w)) - left;
            const height = Math.max(...rects.map((r) => r.y + r.h)) - top;
            const zoom = Math.max(0.1, Math.min(1, (box.width - 64) / width, (box.height - 140) / height));
            view = { zoom, x: (box.width - width * zoom) / 2 - left * zoom, y: (box.height - 56 - height * zoom) / 2 - top * zoom };
            move();
        }

        // ---- changes ----
        function add(node, parent) {
            const made = { id: newId(), width: 220, height: 64, ...node };
            made.x = Math.round(made.x);
            made.y = Math.round(made.y);
            map.nodes.push(made);
            if (parent) map.edges.push({ id: newId(), fromNode: parent.id, toNode: made.id });
            selected = new Set([made.id]);
            return made;
        }

        function addText(x, y, parent) {
            const node = add({ type: 'text', text: '', x, y }, parent);
            commit();
            render();
            edit(node);
        }

        function branch() {
            const [parent] = picked();
            if (!parent || parent.type === 'group') return;
            const siblings = map.edges.filter((e) => e.fromNode === parent.id).length;
            addText(parent.x + size(parent).w + 80, parent.y + siblings * 92, parent);
        }

        function remove() {
            if (!selected.size) return;
            map.nodes = map.nodes.filter((n) => !selected.has(n.id));
            map.edges = map.edges.filter((e) => !selected.has(e.id) && !selected.has(e.fromNode) && !selected.has(e.toNode));
            selected = new Set();
            commit();
            render();
        }

        function colour(value) {
            [...map.nodes, ...map.edges].filter((item) => selected.has(item.id)).forEach((item) => {
                if (value) item.color = value;
                else delete item.color;
            });
            commit();
            render();
        }

        // A frame around the selection, or an empty one in the middle of the view.
        function addFrame() {
            const rects = picked().map(rectOf);
            const at = centre();
            const area = rects.length ? {
                x: Math.min(...rects.map((r) => r.x)) - 32,
                y: Math.min(...rects.map((r) => r.y)) - 48,
                width: Math.max(...rects.map((r) => r.x + r.w)) - Math.min(...rects.map((r) => r.x)) + 64,
                height: Math.max(...rects.map((r) => r.y + r.h)) - Math.min(...rects.map((r) => r.y)) + 80,
            } : { x: at.x - 240, y: at.y - 160, width: 480, height: 320 };
            add({ type: 'group', label: 'Frame', ...area });
            commit();
            render();
        }

        // Each file gets a placeholder card at once; settle() swaps in the file.
        function addFiles(files, at) {
            let { x, y } = at || centre();
            for (const file of files) {
                const mark = `#upload-${newId()}`;
                const name = (file.name || 'file').replace(/[[\]|]/g, ' ');
                add({ type: 'text', text: `[Uploading ${name}\u2026](${mark})`, x, y, width: 360, height: 64 });
                x += 32;
                y += 32;
                void upload(file, mark);
            }
            commit();
            render();
        }

        function edit(node) {
            const card = cardOf(node.id);
            if (!card || !['text', 'group'].includes(node.type)) return;
            const key = node.type === 'group' ? 'label' : 'text';
            const input = el('textarea', 'board-card__input');
            input.value = node[key] || '';
            input.rows = Math.max(1, input.value.split('\n').length);
            input.setAttribute('aria-label', key === 'label' ? 'Frame name' : 'Card text');
            card.querySelector('.board-card__body').replaceChildren(input);
            input.focus();
            input.addEventListener('input', () => {
                node[key] = input.value;
                input.rows = Math.max(1, input.value.split('\n').length);
                onChange();
                drawLines();
            });
            input.addEventListener('blur', () => { commit(); render(); });
            input.addEventListener('keydown', (event) => {
                event.stopPropagation();
                if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
                    event.preventDefault();
                    input.blur();
                    frame.focus();
                }
            });
        }

        function labelLine(edge) {
            const from = nodeById(edge.fromNode);
            const to = nodeById(edge.toNode);
            const shape = curve(rectOf(from), rectOf(to));
            const input = el('input', 'board-edge-label');
            input.value = edge.label || '';
            input.setAttribute('aria-label', 'Line label');
            Object.assign(input.style, { left: shape.x + 'px', top: shape.y + 'px' });
            world.append(input);
            input.focus();
            input.addEventListener('keydown', (event) => {
                event.stopPropagation();
                if (event.key === 'Enter' || event.key === 'Escape') frame.focus();
            });
            input.addEventListener('blur', () => {
                if (input.value.trim()) edge.label = input.value.trim();
                else delete edge.label;
                input.remove();
                commit();
                drawLines();
            });
        }

        // ---- pointer ----
        let stopDrag = null;
        function drag(onMove, onUp) {
            const up = (event) => {
                stopDrag();
                onUp?.(event);
            };
            stopDrag = () => {
                window.removeEventListener('pointermove', onMove);
                window.removeEventListener('pointerup', up);
                stopDrag = null;
            };
            window.addEventListener('pointermove', onMove);
            window.addEventListener('pointerup', up);
        }

        // Two fingers pan and zoom; whatever the first finger was dragging is left where it is.
        const fingers = new Map();
        let pinch = null;
        const spread = () => {
            const [a, b] = [...fingers.values()];
            return { apart: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        };
        frame.addEventListener('pointerdown', (event) => {
            if (event.pointerType !== 'touch') return;
            fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
            if (fingers.size < 2) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            stopDrag?.();
            marquee.hidden = true;
            commit();
            drawLines();
            pinch = spread();
        }, true);
        window.addEventListener('pointermove', (event) => {
            if (!fingers.has(event.pointerId)) return;
            fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
            if (!pinch || fingers.size < 2) return;
            const now = spread();
            view.x += now.x - pinch.x;
            view.y += now.y - pinch.y;
            zoomTo(view.zoom * now.apart / pinch.apart, now.x, now.y);
            pinch = now;
        });
        const lift = (event) => {
            fingers.delete(event.pointerId);
            if (fingers.size < 2) pinch = null;
        };
        window.addEventListener('pointerup', lift);
        window.addEventListener('pointercancel', (event) => {
            lift(event);
            stopDrag?.();
        });

        frame.addEventListener('pointerdown', (event) => {
            const target = event.target;
            if (target.closest('textarea, input, a, video, audio')) return;
            event.preventDefault();
            frame.focus();
            const start = { x: event.clientX, y: event.clientY };
            const card = target.closest('[data-id]');
            const node = card && nodeById(card.dataset.id);
            const panning = event.button === 1 || space;

            if (!panning && node && target.classList.contains('board-resize')) {
                const from = size(node);
                const ratio = card.dataset.type === 'media' && from.h > 64 ? from.h / from.w : 0;
                return drag((e) => {
                    node.width = Math.round(Math.max(80, from.w + (e.clientX - start.x) / view.zoom));
                    node.height = Math.round(ratio ? node.width * ratio
                        : Math.max(48, from.h + (e.clientY - start.y) / view.zoom));
                    place(card, node);
                    drawLines();
                }, commit);
            }
            if (!panning && node && target.classList.contains('board-dot')) {
                const from = rectOf(node);
                return drag((e) => drawLines({ from, to: toMap(e.clientX, e.clientY) }), (e) => {
                    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.board-card');
                    if (over && over.dataset.id !== node.id) {
                        map.edges.push({ id: newId(), fromNode: node.id, toNode: over.dataset.id });
                        commit();
                    } else if (!over) {
                        const at = toMap(e.clientX, e.clientY);
                        return addText(at.x, at.y - 32, node);
                    }
                    drawLines();
                });
            }
            if (!panning && node) {
                if (event.shiftKey) {
                    if (selected.has(node.id)) selected.delete(node.id);
                    else selected.add(node.id);
                } else if (!selected.has(node.id)) {
                    selected = new Set([node.id]);
                }
                paint();
                const moving = new Set(picked());
                // A frame carries what sits inside it.
                [...moving].filter((n) => n.type === 'group').forEach((group) => {
                    const area = rectOf(group);
                    map.nodes.forEach((n) => {
                        const r = rectOf(n);
                        if (r.x >= area.x && r.y >= area.y && r.x + r.w <= area.x + area.w && r.y + r.h <= area.y + area.h) moving.add(n);
                    });
                });
                const origins = [...moving].map((n) => ({ n, x: n.x, y: n.y }));
                return drag((e) => {
                    origins.forEach(({ n, x, y }) => {
                        n.x = Math.round(x + (e.clientX - start.x) / view.zoom);
                        n.y = Math.round(y + (e.clientY - start.y) / view.zoom);
                        place(cardOf(n.id), n);
                    });
                    drawLines();
                }, commit);
            }
            if (!panning && target.dataset.edge) {
                selected = new Set([target.dataset.edge]);
                return paint();
            }
            if (!panning && event.shiftKey) {
                const box = frame.getBoundingClientRect();
                const a = toMap(start.x, start.y);
                return drag((e) => {
                    Object.assign(marquee.style, {
                        left: Math.min(start.x, e.clientX) - box.left + 'px', top: Math.min(start.y, e.clientY) - box.top + 'px',
                        width: Math.abs(e.clientX - start.x) + 'px', height: Math.abs(e.clientY - start.y) + 'px',
                    });
                    marquee.hidden = false;
                    const b = toMap(e.clientX, e.clientY);
                    selected = new Set(map.nodes.filter((n) => {
                        const r = rectOf(n);
                        return r.x < Math.max(a.x, b.x) && r.x + r.w > Math.min(a.x, b.x)
                            && r.y < Math.max(a.y, b.y) && r.y + r.h > Math.min(a.y, b.y);
                    }).map((n) => n.id));
                    paint();
                }, () => { marquee.hidden = true; });
            }
            if (!panning) { selected = new Set(); paint(); }
            const origin = { x: view.x, y: view.y };
            drag((e) => {
                view.x = origin.x + e.clientX - start.x;
                view.y = origin.y + e.clientY - start.y;
                move();
            });
        });

        frame.addEventListener('dblclick', (event) => {
            if (event.target.closest('textarea, input, a, video, audio')) return;
            const edge = map.edges.find((e) => e.id === event.target.dataset.edge);
            if (edge) return labelLine(edge);
            const card = event.target.closest('[data-id]');
            if (card) return edit(nodeById(card.dataset.id));
            const at = toMap(event.clientX, event.clientY);
            addText(at.x - 110, at.y - 32);
        });

        // Scroll pans; Ctrl/Cmd-scroll (and trackpad pinch) zooms.
        frame.addEventListener('wheel', (event) => {
            event.preventDefault();
            if (event.ctrlKey || event.metaKey) {
                zoomTo(view.zoom * Math.exp(-event.deltaY * 0.004), event.clientX, event.clientY);
            } else {
                view.x -= event.shiftKey ? event.deltaY : event.deltaX;
                view.y -= event.shiftKey ? 0 : event.deltaY;
                move();
            }
        }, { passive: false });

        frame.addEventListener('keydown', (event) => {
            if (event.target !== frame) return;
            const key = event.key.toLowerCase();
            const command = event.ctrlKey || event.metaKey;
            const nudge = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[key];
            const [first] = picked();
            if (key === ' ') space = true;
            else if (command && key === 'z') travel(event.shiftKey ? future : past, event.shiftKey ? past : future);
            else if (command && key === 'y') travel(future, past);
            else if (command && key === 'a') { selected = new Set(map.nodes.map((n) => n.id)); paint(); }
            else if (key === 'delete' || key === 'backspace') remove();
            else if (key === 'escape') { selected = new Set(); paint(); }
            else if (nudge && first) {
                const step = event.shiftKey ? 24 : 4;
                picked().forEach((n) => { n.x += nudge[0] * step; n.y += nudge[1] * step; });
                commit();
                render();
            } else if (key === 'enter' && first) edit(first);
            else if (key === 'tab' && first && !event.shiftKey) branch();
            else return;
            event.preventDefault();
        });
        frame.addEventListener('keyup', (event) => { if (event.key === ' ') space = false; });
        frame.addEventListener('blur', () => { space = false; });

        // ---- clipboard and drop ----
        frame.addEventListener('copy', (event) => {
            if (event.target !== frame || !picked().length) return;
            const ids = new Set(picked().map((n) => n.id));
            event.clipboardData.setData('text/plain', JSON.stringify({
                [CLIP]: true, nodes: picked(), edges: map.edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode)),
            }));
            event.preventDefault();
        });

        frame.addEventListener('paste', (event) => {
            if (event.target !== frame) return;
            event.preventDefault();
            const files = [...event.clipboardData.files];
            if (files.length) return void addFiles(files);
            const text = event.clipboardData.getData('text/plain').trim();
            if (!text) return;
            let copied = null;
            try { copied = JSON.parse(text); } catch { /* ordinary text */ }
            const at = centre();
            if (copied && copied[CLIP]) {
                const ids = new Map(copied.nodes.map((n) => [n.id, newId()]));
                copied.nodes.forEach((n) => map.nodes.push({ ...n, id: ids.get(n.id), x: n.x + 32, y: n.y + 32 }));
                copied.edges.forEach((e) => map.edges.push({ ...e, id: newId(), fromNode: ids.get(e.fromNode), toNode: ids.get(e.toNode) }));
                selected = new Set(ids.values());
            } else if (/^https?:\/\/\S+$/.test(text)) {
                add({ type: 'link', url: text, x: at.x - 160, y: at.y - 32, width: 320 });
            } else {
                add({ type: 'text', text, x: at.x - 110, y: at.y - 32 });
            }
            commit();
            render();
        });

        frame.addEventListener('dragover', (event) => {
            const types = event.dataTransfer.types;
            if (types.includes('Files') || types.includes('application/x-mu-note')) event.preventDefault();
        });
        frame.addEventListener('drop', (event) => {
            event.preventDefault();
            const at = toMap(event.clientX, event.clientY);
            const note = event.dataTransfer.getData('application/x-mu-note');
            if (note) {
                add({ type: 'file', file: note.endsWith('.canvas') ? note : `${note}.md`, x: at.x, y: at.y, width: 300, height: 180 });
                commit();
                return render();
            }
            void addFiles([...event.dataTransfer.files], at);
        });

        // ---- toolbar ----
        const actions = {
            add: () => { const at = centre(); const step = map.nodes.length % 5 * 24; addText(at.x - 110 + step, at.y - 32 + step); },
            frame: addFrame,
            media: () => picker.click(),
            branch,
            remove,
            undo: () => travel(past, future),
            redo: () => travel(future, past),
            'zoom-out': () => zoomTo(view.zoom / 1.25),
            'zoom-reset': () => zoomTo(1),
            'zoom-in': () => zoomTo(view.zoom * 1.25),
            fit,
        };
        host.querySelectorAll('button[data-board]').forEach((button) => {
            button.addEventListener('click', () => { actions[button.dataset.board](); });
        });
        const swatches = host.querySelector('[data-board="colors"]');
        ['', ...COLORS].forEach((value) => {
            const swatch = el('button', 'board-swatch');
            swatch.type = 'button';
            swatch.title = value ? `Colour ${value}` : 'Automatic colour';
            swatch.setAttribute('aria-label', swatch.title);
            if (value) swatch.dataset.tone = value;
            swatch.addEventListener('click', () => colour(value));
            swatches.append(swatch);
        });
        picker.addEventListener('change', () => { void addFiles([...picker.files]); picker.value = ''; });

        return {
            load(data) {
                map = { ...data, nodes: data.nodes || [], edges: data.edges || [] };
                selected = new Set();
                past = [];
                future = [];
                present = JSON.stringify(map);
                render();
                fit();
            },
            data: () => map,
            /** Finish a placeholder here and in undo history. False if it is not on this board. */
            settle(mark, card) {
                if (!window.MuBoard.settle(map, mark, card)) return false;
                const patch = (text) => {
                    const old = JSON.parse(text);
                    window.MuBoard.settle(old, mark, card);
                    return JSON.stringify(old);
                };
                past = past.map(patch);
                future = future.map(patch);
                present = JSON.stringify(map);
                onChange();
                render();
                return true;
            },
        };
    };

    /** Turn a board's placeholder card into its file card, or remove it (card is null). */
    window.MuBoard.settle = (map, mark, card) => {
        const node = (map.nodes || []).find((n) => n.type === 'text' && n.text.includes(`](${mark})`));
        if (!node) return false;
        if (card) {
            Object.assign(node, card);
            delete node.text;
        } else {
            map.nodes = map.nodes.filter((n) => n !== node);
            map.edges = (map.edges || []).filter((e) => e.fromNode !== node.id && e.toNode !== node.id);
        }
        return true;
    };
})();
