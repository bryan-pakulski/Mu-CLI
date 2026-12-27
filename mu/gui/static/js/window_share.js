// Window sharing (mu/sandbox/window_share.py). The user picks a window in the browser's own
// picker, sees a preview and confirms; only then can the agent's tools ask this tab for
// stills and recordings. The stream never leaves the tab except as those captures.
(() => {
    "use strict";
    const HEARTBEAT_MS = 20000;
    const MAX_WIDTH = 1920;
    const SLICE_MS = 1000;
    // Live streams, by grant id. Kept out of Alpine: its proxies break MediaStream.
    const shares = new Map();

    async function post(path, { body, secret, type } = {}) {
        const { token } = await (await fetch("/api/csrf", { credentials: "same-origin" })).json();
        const headers = { "x-mucli-csrf": token };
        if (secret) headers["x-mu-share-secret"] = secret;
        if (type) headers["content-type"] = type;
        const r = await fetch(`/api/sandbox/windows/${path}`, { method: "POST", credentials: "same-origin", headers, body });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error(data.detail || `HTTP ${r.status}`), { status: r.status });
        return data;
    }

    const store = () => window.Alpine.store("windowShare");
    const toast = (text, tone) => window.WashToast?.show(text, tone);
    const release = stream => stream.getTracks().forEach(track => track.stop());

    async function openVideo(stream) {
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play();
        return video;
    }

    // A uniform frame is blank; the same hash as last time is an unchanged window.
    function inspect(share, ctx, width, height) {
        const { data } = ctx.getImageData(0, 0, width, height);
        let hash = 0, min = 255, max = 0;
        for (let i = 0; i < data.length; i += 4) {
            const v = (data[i] + data[i + 1] + data[i + 2]) / 3;
            hash = (Math.imul(hash, 31) + data[i] * 65536 + data[i + 1] * 256 + data[i + 2]) | 0;
            if (v < min) min = v;
            if (v > max) max = v;
        }
        const unchanged = hash === share.lastHash;
        share.lastHash = hash;
        return { blank: max - min < 3, unchanged };
    }

    async function snapshot(share) {
        const { videoWidth, videoHeight } = share.video;
        if (!videoWidth) throw new Error("the window gave no picture; it may be minimised");
        const scale = Math.min(1, MAX_WIDTH / videoWidth);
        const width = Math.max(1, Math.round(videoWidth * scale)), height = Math.max(1, Math.round(videoHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(share.video, 0, 0, width, height);
        const blob = await new Promise(done => canvas.toBlob(done, "image/png"));
        if (!blob) throw new Error("the browser could not save the picture");
        return { blob, meta: { width, height, ...inspect(share, ctx, width, height) } };
    }

    function recordStart(share, maxSeconds) {
        if (share.recording) throw new Error("already recording; stop that recording first");
        if (!window.MediaRecorder) throw new Error("this browser can't record video");
        const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"]
            .find(t => MediaRecorder.isTypeSupported(t));
        const recorder = new MediaRecorder(share.stream, type ? { mimeType: type, videoBitsPerSecond: 4e6 } : {});
        const recording = { recorder, chunks: [], startedAt: performance.now(), seconds: 0 };
        recording.finished = new Promise(resolve => {
            recorder.addEventListener("stop", () => {
                recording.seconds = Math.round((performance.now() - recording.startedAt) / 100) / 10;
                clearTimeout(recording.timer);
                store().setRecording(share.grantId, false);
                resolve();
            });
        });
        recorder.addEventListener("dataavailable", ev => { if (ev.data?.size) recording.chunks.push(ev.data); });
        recorder.start(SLICE_MS);
        recording.timer = setTimeout(() => { if (recorder.state !== "inactive") recorder.stop(); }, maxSeconds * 1000);
        share.recording = recording;
        store().setRecording(share.grantId, true);
    }

    async function recordStop(share) {
        const recording = share.recording;
        if (!recording) throw new Error("nothing is being recorded");
        if (recording.recorder.state !== "inactive") recording.recorder.stop();
        await recording.finished;
        share.recording = null;
        const type = (recording.recorder.mimeType || "video/webm").split(";")[0];
        return { blob: new Blob(recording.chunks, { type }), meta: { seconds: recording.seconds } };
    }

    async function answer(share, ev) {
        const path = `${encodeURIComponent(share.grantId)}/results/${encodeURIComponent(ev.command_id)}`;
        try {
            let result = { blob: null, meta: {} };
            if (ev.action === "snapshot") result = await snapshot(share);
            else if (ev.action === "record_start") recordStart(share, Number(ev.params?.max_seconds) || 60);
            else if (ev.action === "record_stop") result = await recordStop(share);
            else throw new Error(`unknown request: ${ev.action}`);
            await post(`${path}?meta=${encodeURIComponent(JSON.stringify(result.meta))}`,
                { secret: share.secret, body: result.blob, type: result.blob?.type });
        } catch (error) {
            // Tell the waiting tool why; if that fails too, it times out with its own message.
            await post(`${path}?error=${encodeURIComponent(error.message)}`, { secret: share.secret }).catch(() => {});
        }
    }

    // Stop the capture in this tab. The server is told separately, when it doesn't know yet.
    function drop(grantId) {
        const share = shares.get(grantId);
        if (!share) return null;
        shares.delete(grantId);
        clearInterval(share.heartbeat);
        if (share.recording && share.recording.recorder.state !== "inactive") share.recording.recorder.stop();
        release(share.stream);
        share.video.srcObject = null;
        store().forget(grantId);
        return share;
    }

    function begin(grant, stream, video, secret) {
        const share = { grantId: grant.id, stream, video, secret, lastHash: null, recording: null };
        shares.set(grant.id, share);
        share.heartbeat = setInterval(() => {
            post(`${encodeURIComponent(grant.id)}/heartbeat`, { secret }).catch(error => {
                // Only a refusal ends the share; a network blip may pass.
                if (error.status === 409 && drop(grant.id)) toast("Window sharing ended.", "attention");
            });
        }, HEARTBEAT_MS);
        stream.getVideoTracks()[0].addEventListener("ended", () => store().stop(grant.id));
        store().remember(grant.id);
    }

    function preview(grant, stream, video, surface) {
        const body = document.createElement("div");
        body.className = "w-window-share";
        const add = (tag, text, cls) => {
            const el = document.createElement(tag);
            if (text) el.textContent = text;
            if (cls) el.className = cls;
            body.append(el);
            return el;
        };
        add("p", `The agent asked for: ${grant.target}`);
        video.className = "w-window-share__preview";
        video.setAttribute("aria-label", "Preview of the window you picked");
        body.append(video);
        add("p", "Check that this is one window, not your whole screen. The agent can take pictures and record video of it, without sound, until access ends. Pictures go to the model provider, and secrets in them are not removed.");
        const row = add("div", "", "w-btn-row");
        const button = (label, variant) => {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "w-btn";
            b.dataset.variant = variant;
            b.textContent = label;
            row.append(b);
            return b;
        };
        const share = button("Share with the agent", "primary");
        const cancel = button("Cancel", "secondary");
        let settled = false;
        const abandon = () => { if (!settled) { settled = true; release(stream); } };
        stream.getVideoTracks()[0].addEventListener("ended", () => { if (!settled) { settled = true; window.WashSheet.close(); } });
        cancel.addEventListener("click", () => { abandon(); window.WashSheet.close(); });
        share.addEventListener("click", async () => {
            if (settled) return;
            settled = true;
            share.disabled = true;
            try {
                if (grant.status === "pending" && !(await store().approve(grant))) throw new Error("The request could not be approved.");
                const { secret } = await post(`${encodeURIComponent(grant.id)}/start`,
                    { body: JSON.stringify({ surface }), type: "application/json" });
                begin(grant, stream, video, secret);
            } catch (error) {
                release(stream);
                toast(error.message, "danger");
            }
            window.WashSheet.close();
        });
        window.WashSheet.open({ title: "Share this window?", body, focus: true, onClose: abandon });
    }

    document.addEventListener("alpine:init", () => {
        window.Alpine.store("windowShare", {
            here: [],       // grant ids this tab is sharing
            recording: [],  // the ones being recorded right now
            supported() { return Boolean(navigator.mediaDevices?.getDisplayMedia); },
            sharing(id) { return this.here.includes(id); },
            isRecording(id) { return this.recording.includes(id); },
            remember(id) { this.here = [...this.here.filter(x => x !== id), id]; },
            forget(id) { this.here = this.here.filter(x => x !== id); this.setRecording(id, false); },
            setRecording(id, on) { this.recording = [...this.recording.filter(x => x !== id), ...(on ? [id] : [])]; },
            approve(grant) {
                return window.Alpine.store("sandbox").decide(grant.id, "approve",
                    { duration_minutes: Math.max(1, Math.round((grant.seconds || 900) / 60)) });
            },
            // Call from a click: browsers only open their picker for one.
            async choose(grant) {
                if (!this.supported()) {
                    toast("This browser can't share a window here. Open Mu in a desktop browser on localhost or HTTPS.", "danger");
                    return;
                }
                let stream;
                try {
                    stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: "window", frameRate: 30 }, audio: false });
                } catch (error) {
                    toast(error.name === "NotAllowedError" ? "No window was shared." : error.message, "attention");
                    return;
                }
                const surface = stream.getVideoTracks()[0].getSettings().displaySurface || "";
                if (surface === "monitor") {
                    release(stream);
                    toast("That was a whole screen. Pick a single window.", "danger");
                    return;
                }
                try {
                    preview(grant, stream, await openVideo(stream), surface);
                } catch (error) {
                    release(stream);
                    toast(error.message, "danger");
                }
            },
            async stop(id) {
                const share = drop(id);
                if (share) await post(`${encodeURIComponent(id)}/stop`, { secret: share.secret }).catch(() => {});
            },
            onEvent(ev) {
                const share = shares.get(ev.grant_id);
                if (!share) return;
                if (ev.event === "command") answer(share, ev);
                else if (ev.event === "ended") drop(ev.grant_id);
            },
        });
    });
    window.addEventListener("mu:window-share", ev => store()?.onEvent(ev.detail || {}));
})();
