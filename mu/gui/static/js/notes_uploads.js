// Uploads from the Notes page. A placeholder link goes into the page or board first and is
// swapped for the file when the upload ends, even if you have moved to another page.
(function () {
    'use strict';
    const MAX_BYTES = 4 * 1024 ** 3;
    const MEDIA_DIR = '.media/';

    // Markdown with the placeholder replaced by the file, or removed when the upload failed.
    const swap = (text, mark, saved, name) => text.replace(
        new RegExp(`\\[[^\\]\\n]*\\]\\(${mark}\\)`), () => (saved ? `![${name}](${saved.url})` : ''));

    const naturalSize = (url) => new Promise((resolve) => {
        const image = new Image();
        image.onload = () => resolve({ w: image.naturalWidth, h: image.naturalHeight });
        image.onerror = () => resolve(null);
        image.src = url;
    });

    // The whiteboard card that shows a stored file.
    async function cardFor(saved) {
        const kind = window.MuEditor.kindOf(saved.url);
        const card = { type: 'file', file: MEDIA_DIR + saved.name, width: 360,
            height: { video: 210, audio: 64, pdf: 460, file: 64 }[kind] || 240 };
        const real = kind === 'image' && await naturalSize(saved.url);
        if (real) {
            card.width = Math.min(480, real.w);
            card.height = Math.round(card.width * real.h / real.w);
        }
        return card;
    }

    window.MuNoteUploads = function ({ api, toast, status, settleOpen }) {
        const running = new Map();   // mark -> fraction sent
        const paint = () => {
            const sent = [...running.values()];
            const percent = Math.floor(100 * sent.reduce((a, b) => a + b, 0) / (sent.length || 1));
            status.textContent = sent.length
                ? `Uploading ${sent.length} file${sent.length === 1 ? '' : 's'} \u00b7 ${percent}%` : '';
        };

        async function send(file, mark) {
            const { token } = await (await fetch('/api/csrf')).json();
            return new Promise((resolve, reject) => {
                const request = new XMLHttpRequest();
                request.open('PUT', '/api/notes/media?name=' + encodeURIComponent(file.name || 'file'));
                request.setRequestHeader('x-mucli-csrf', token);
                request.responseType = 'json';
                request.upload.onprogress = (event) => {
                    if (event.lengthComputable) running.set(mark, event.loaded / event.total);
                    paint();
                };
                request.onload = () => (request.status === 200 ? resolve(request.response)
                    : reject(new Error(request.response?.detail || `Upload failed (${request.status})`)));
                request.onerror = () => reject(new Error(`Upload of ${file.name} was interrupted`));
                request.send(file);
            });
        }

        // The page holding the placeholder is closed: find it and rewrite it on disk.
        async function settleStored(mark, saved, name, card) {
            const { notes } = await api('?q=' + encodeURIComponent(mark));
            for (const note of notes) {
                const stored = await api('/doc?id=' + encodeURIComponent(note.id));
                let content;
                if (note.kind === 'canvas') {
                    const map = JSON.parse(stored.content);
                    if (!window.MuBoard.settle(map, mark, card)) continue;
                    content = JSON.stringify(map, null, 2);
                } else {
                    content = swap(stored.content, mark, saved, name);
                    if (content === stored.content) continue;
                }
                await api('/doc', 'PUT', { id: note.id, content, version: stored.version });
            }
        }

        return {
            busy: () => running.size > 0,
            swap,
            async start(file, mark) {
                const name = (file.name || 'file').replace(/[[\]|]/g, ' ');
                running.set(mark, 0);
                paint();
                let saved = null;
                try {
                    if (file.size > MAX_BYTES) throw new Error(`${name} is larger than 4 GB`);
                    saved = await send(file, mark);
                } catch (error) {
                    toast(error.message, 'danger');
                }
                try {
                    const card = saved && await cardFor(saved);
                    if (!settleOpen(mark, saved, name, card)) await settleStored(mark, saved, name, card);
                } catch (error) {
                    toast(`${name} uploaded, but the page was not updated: ${error.message}`, 'danger');
                } finally {
                    running.delete(mark);
                    paint();
                }
            },
        };
    };
})();
