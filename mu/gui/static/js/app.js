// μcli GUI — chat-first frontend wired to FastAPI + SSE.
//
// Alpine stores:
//   chat       — turn buffer, history fetch, send
//   sessions   — list/switch/create/delete sessions
//   mode       — agent mode tabs (default/debug/feature/...)
//   prompts    — pending blocking-prompt queue (modal)
//   tokens     — running token meter
//   toast      — ephemeral notifications (error/success/info)
//
// Bootstrap order is in DOMContentLoaded at the bottom.

// Design-token access for canvas/SVG drawing. tokens.css is the only source
// of visual values; canvas cannot resolve var(), so read the computed token.
function muCssToken(name, fallback = "") {
    try {
        const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return value || fallback;
    } catch (_) {
        return fallback;
    }
}

// Resolve any CSS colour string to [r, g, b, a] so canvas code can apply
// data-driven alpha to a token colour.
const _muColorCache = new Map();
function muColorRgba(color) {
    if (_muColorCache.has(color)) return _muColorCache.get(color);
    let rgba = [128, 128, 128, 1];
    try {
        const probe = document.createElement("canvas").getContext("2d");
        probe.fillStyle = "#000";
        probe.fillStyle = color;
        const v = String(probe.fillStyle);
        if (v[0] === "#") {
            const n = parseInt(v.slice(1, 7), 16);
            rgba = [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
        } else {
            const m = v.match(/[\d.]+/g);
            if (m && m.length >= 3) rgba = [+m[0], +m[1], +m[2], m.length > 3 ? +m[3] : 1];
        }
    } catch (_) { /* keep neutral fallback */ }
    _muColorCache.set(color, rgba);
    return rgba;
}

function muTokenAlpha(name, alpha) {
    const [r, g, b, a] = muColorRgba(muCssToken(name));
    return `rgba(${r}, ${g}, ${b}, ${(a * alpha).toFixed(3)})`;
}

// Context layer colours (G§1.4): every chart maps a layer through its own
// Wash pigment, --wash-layer-<id>, so L1A and L4 (which the server sends
// without a hue) are coloured like every other layer. The legacy server hue
// map is only a fallback for payloads that carry no layer id; unknown layers
// (and FREE) stay neutral.
const MU_LAYER_IDS = Object.freeze(["L0", "L1A", "L1B", "L2", "L3", "L4", "L4B", "L5"]);
const MU_LAYER_HUE_ID = Object.freeze({
    210: "L0",    // L0  system prompt
    168: "L1B",   // L1B skills
    280: "L2",    // L2  summary
    25: "L3",     // L3  active goal
    50: "L4B",    // L4B retrieved snippets
    358: "L5",    // L5  live history
});
function muLayerToken(id, hue) {
    const key = MU_LAYER_IDS.includes(String(id)) ? String(id) : MU_LAYER_HUE_ID[hue];
    return key ? `--wash-layer-${key}` : "--wash-neutral-pigment";
}
function muLayerColor(id, hue) {
    return `var(${muLayerToken(id, hue)})`;
}

// Session type icons: the Wash line icons from the shared sprite (the same set as
// the rail), so a session's type reads in the site's own style everywhere.
const MUCLI_SESSION_TYPE_ICON_NAMES = Object.freeze({ workspace: "folder", container: "box", chat: "message-circle" });

// The rail represents user prompts (conversation checkpoints), not arbitrary
// provider/tool messages. Scan bounded raw-turn pages until each explicit
// history load has found a useful checkpoint batch.
const WEB_HISTORY_PAGE_TURNS = 200;
// A slot that went busy this recently is spared by the server-busy reconcile:
// the server marks a session busy only once the turn thread starts.
const LOCAL_BUSY_GRACE_MS = 10000;
const WEB_HISTORY_CHECKPOINT_BATCH = 5;
const WEB_HISTORY_CHECKPOINT_SCAN_PAGES = 6;

window.sessionTypeIconName = function sessionTypeIconName(type) {
    const normalized = type === "container" || type === "chat" ? type : "workspace";
    return MUCLI_SESSION_TYPE_ICON_NAMES[normalized];
};

window.sessionTypeIconMarkup = function sessionTypeIconMarkup(type, className = "w-icon") {
    const normalized = type === "container" || type === "chat" ? type : "workspace";
    const safeClass = String(className || "w-icon").replace(/[^A-Za-z0-9 _-]/g, "");
    return `<svg class="${safeClass}" aria-hidden="true" focusable="false"><use href="/static/icons/wash.svg#i-${MUCLI_SESSION_TYPE_ICON_NAMES[normalized]}"></use></svg>`;
};

// Session avatar (components/avatar.css): a flat tile with the session type's line icon.
// sessionMonogram / sessionPigment stay for the Android parity table and anything that
// still wants a stable per-session colour.
const MUCLI_AVATAR_PIGMENTS = Object.freeze(["lagoon", "meadow", "sun", "apricot", "rose", "lilac", "sky", "plum"]);
const MUCLI_AVATAR_BADGE = Object.freeze({ workspace: "folder", container: "box", chat: "message-circle" });

window.sessionMonogram = function sessionMonogram(name) {
    const raw = String(name || "").trim();
    const words = raw.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean);
    if (!words.length) return "?";
    if (words.length === 1) {
        const word = words[0];
        return (word[0].toUpperCase() + (word[1] || "").toLowerCase());
    }
    return (words[0][0] + words[1][0]).toUpperCase();
};

window.sessionPigment = function sessionPigment(name) {
    let hash = 0;
    for (const ch of String(name || "")) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    return MUCLI_AVATAR_PIGMENTS[hash % MUCLI_AVATAR_PIGMENTS.length];
};

window.sessionAvatarMarkup = function sessionAvatarMarkup(name, type, size = "") {
    const normalized = type === "container" || type === "chat" ? type : "workspace";
    const sizeAttr = size === "sm" || size === "lg" ? ` data-size="${size}"` : "";
    return `<span class="w-avatar" data-type="${normalized}"${sizeAttr} aria-hidden="true">`
        + `<svg class="w-icon" focusable="false"><use href="/static/icons/wash.svg#i-${MUCLI_AVATAR_BADGE[normalized]}"></use></svg></span>`;
};

// MUCLI_CONTAINER_PERSISTENCE_V1 — actionable session-load errors.
window.describeSessionLoadError = function describeSessionLoadError(payload, fallbackTitle = "Session could not be loaded") {
    const root = payload && typeof payload === "object" ? payload : {};
    const detail = root.detail !== undefined ? root.detail : payload;
    if (detail && typeof detail === "object") {
        const title = String(detail.title || fallbackTitle);
        const message = String(detail.message || "The session could not be loaded.");
        const steps = Array.isArray(detail.resolution_steps) ? detail.resolution_steps : [];
        const technical = String(detail.technical_detail || "").trim();
        const lines = [message];
        if (steps.length) {
            lines.push("", "Resolution:", ...steps.map((step, index) => `${index + 1}. ${step}`));
        }
        if (technical) lines.push("", `Technical detail: ${technical}`);
        return { title, text: lines.join("\n"), code: String(detail.code || "session_load_failed") };
    }
    const text = typeof detail === "string" && detail.trim()
        ? detail.trim()
        : fallbackTitle;
    return { title: fallbackTitle, text, code: "session_load_failed" };
};

document.addEventListener("alpine:init", () => {
    Alpine.store("chat", {
        // Multi-session: each session has its own slot in `chats`. The
        // `currentName` selector flips when the user clicks a different
        // session in the sidebar. Top-level getters (turns, busy, …)
        // proxy to the focused slot, so existing template bindings like
        // `$store.chat.turns` keep working without per-template changes.
        chats: {},
        currentName: null,
        // Connection status (SSE) is a global concern, not per-session.
        connected: null,
        // Durable jobs waiting on a human (NEEDS_HUMAN / CONFLICTED). Fed
        // by the controller's `job_attention` SSE push + a cold-start fetch;
        // drives the badge on the Engineering-work button.
        jobAttentionCount: 0,
        async loadJobAttention() {
            try {
                const r = await fetch("/api/jobs/attention", { cache: "no-store" });
                if (!r.ok) return;
                const data = await r.json();
                this.jobAttentionCount = Number(data.count || 0);
            } catch { /* daemon may not host jobs; badge stays 0 */ }
        },
        lastOpenAt: 0,
        _renderRaf: 0,
        _scrollRaf: 0,
        _highlightRaf: 0,
        copiedMessageId: null,

        // ---------- per-session slot management ----------------------

        _newSlot() {
            return {
                turns: [],
                busy: false,
                // Interim messages waiting to join the running turn (mu.session.interim).
                queued: [],
                externalActive: false,
                clock: 0,
                // A history reload was requested while a turn was in flight
                // (SSE reconnect or a session_updated from another process).
                // The in-flight assistant text isn't saved server-side yet,
                // so reloading mid-stream would wipe it and leave only the
                // tail deltas in a fresh turn ("output disappeared mid
                // response"). Defer the reload until the turn completes.
                pendingReload: false,
                historyHydrated: false,
                historyLoading: false,
                // A response hand-off waits for replacement text before
                // retiring the previous readable response.  Keeping the
                // timer per session prevents background sessions from
                // disturbing the focused transcript.
                handoffTimer: null,
                // Round-44 F4: streaming deltas coalesce per slot. Text
                // accumulates in pendingDelta and flushes to the turn at a
                // fixed cadence (RAF + 32ms floor) instead of running the
                // full O(history) turn lookup + re-markdown per token.
                pendingDelta: null,
                deltaTimer: null,
                // Round-44 F3: backward pagination cursors. hasMore turns
                // exist above start_index; olderLoading guards one request
                // at a time. hasMoreTurns is exposed for the header button.
                oldestLoadedIndex: null,
                windowEndIndex: null,
                totalHistoryTurns: 0,
                hasMoreTurns: false,
                olderLoading: false,
                activeStageId: null,
                suppressEdgeLoadUntil: 0,
            };
        },
        _slot(name) {
            const key = name || this.currentName || "__default__";
            if (!this.chats[key]) this.chats[key] = this._newSlot();
            return this.chats[key];
        },
        current() { return this._slot(); },
        focus(name) {
            const prev = this.currentName;
            this.currentName = name || null;
            this._slot(name);   // ensure created
            this.followOutput = true;
            // Round-48 F5: the SSE stream is server-filtered to the focused
            // session (r47 F3) — switching focus MUST reconnect with the new
            // filter, or the newly focused session silently receives no
            // live events while the connection looks healthy. Guard: only
            // reconnect on an actual session change.
            if ((prev || null) !== (this.currentName || null)) {
                try {
                    const context = Alpine.store("context");
                    context.reset();
                    if (this.currentName) context.prime(this.currentName);
                } catch (e) { /* context meter is display-only */ }
            }
            if ((prev || null) !== (this.currentName || null)
                && typeof window.__muReconnectWithFocus === "function") {
                // bootSSE owns the stream; it publishes its reconnect hook
                // on window (the function is scoped inside bootSSE).
                window.__muReconnectWithFocus();
            }
            // Double-RAF: first frame lets Alpine swap the x-for turns to the
            // new session, second frame lets the DOM layout with the new
            // content. A single RAF fires before Alpine renders → scrollHeight
            // is stale → we land mid-content instead of at the bottom.
            requestAnimationFrame(() => {
                requestAnimationFrame(() => this.scroll(true));
            });
        },

        // Back-compat top-level getters: legacy templates read e.g.
        // `$store.chat.turns` / `$store.chat.busy`. Route those to the
        // focused slot so we don't have to rewrite every binding.
        get turns()          { return this._slot().turns; },
        set turns(v)         { this._slot().turns = v; },
        get busy()           { return this._slot().busy; },
        set busy(v)          { this._slot().busy = v; },
        get externalActive() { return this._slot().externalActive; },
        set externalActive(v){ this._slot().externalActive = v; },
        get clock()          { return this._slot().clock; },
        set clock(v)         { this._slot().clock = v; },
        get activeStageId()  { return this._slot().activeStageId; },
        set activeStageId(v) { this._slot().activeStageId = v; },
        get historyLoading() { return this._slot().historyLoading; },
        get stages() {
            const seen = new Set();
            return this.turns
                .filter(turn => {
                    if (turn.role !== "user") return false;
                    const key = Number.isInteger(turn.historyIndex)
                        ? `history:${turn.historyIndex}`
                        : `live:${turn.id}`;
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                })
                .map(turn => ({
                    id: turn.id,
                    historyIndex: turn.historyIndex,
                    text: String(turn.text || "(attachment)")
                        .replace(/\s+/g, " ").trim().slice(0, 72),
                }));
        },

        // ---------- helpers ------------------------------------------

        _id(prefix) {
            return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        },
        async copyMessage(text, messageId) {
            if (!text || !(await copyToClipboard(text))) return;
            this.copiedMessageId = messageId;
            setTimeout(() => {
                if (this.copiedMessageId === messageId) this.copiedMessageId = null;
            }, 1500);
        },
        _lastTurn(slot) {
            const turns = slot.turns;
            return turns.length ? turns[turns.length - 1] : null;
        },
        // MUCLI_SINGLE_TRACE_LIVE_INTERIM_V1: one authoritative running trace per session.
        _currentTrace(slot) {
            const turns = this._flattenTimeline(slot.turns);
            for (let index = turns.length - 1; index >= 0; index -= 1) {
                const turn = turns[index];
                if (turn.role === "trace") return turn;
            }
            return null;
        },
        _activeTrace(slot) {
            let active = null;
            const turns = this._flattenTimeline(slot.turns);
            for (let index = turns.length - 1; index >= 0; index -= 1) {
                const turn = turns[index];
                if (turn.role !== "trace" || !turn.running) continue;
                if (active === null) {
                    active = turn;
                    continue;
                }
                // Retire stale duplicate flags left by reconnect/order races.
                turn.running = false;
                turn.elapsed = turn.elapsed || (
                    turn.startedAt
                        ? ((Date.now() - turn.startedAt) / 1000).toFixed(1)
                        : null
                );
            }
            return active;
        },
        // While a turn runs, its newest assistant text is a status update, not the answer.
        isLiveStatus(turn) {
            if (!turn || turn.role !== "assistant" || !turn.text) return false;
            const slot = this.current();
            if (!slot.busy) return false;
            for (let i = slot.turns.length - 1; i >= 0; i -= 1) {
                const t = slot.turns[i];
                if (t.role === "user") return false;
                if (t.role === "assistant" && t.text) return t.id === turn.id;
            }
            return false;
        },
        isActiveTrace(turn) {
            if (!turn || turn.role !== "trace" || !turn.running) return false;
            const active = this._activeTrace(this.current());
            return Boolean(active && active.id === turn.id);
        },
        _hasStreamingAssistant(slot) {
            return this._flattenTimeline(slot.turns).some(turn =>
                turn.role === "assistant" && turn.streaming
            );
        },
        _closeStreamingAssistants(slot, exceptId = null) {
            for (const turn of this._flattenTimeline(slot.turns)) {
                if (
                    turn.role === "assistant"
                    && turn.streaming
                    && (!exceptId || turn.id !== exceptId)
                ) {
                    turn.streaming = false;
                    turn.html = renderMarkdown(turn.text || "");
                }
            }
        },
        _ensureTrace(slot) {
            let trace = this._activeTrace(slot);
            if (trace) return trace;
            // Reload reconstructs the current tool/thinking block as history.
            // Resume that block instead of adding a second "thinking" row.
            const previous = this._latestTurn(slot);
            if (previous?.role === "trace" && Number.isInteger(previous.historyIndex)) {
                previous.running = true;
                previous.startedAt = Date.now();
                previous.elapsed = null;
                return previous;
            }
            trace = {
                id: this._id("tr"),
                role: "trace",
                events: [],
                open: false,
                running: true,
                startedAt: Date.now(),
                elapsed: null,
            };
            slot.turns.push(trace);
            this._layoutLive(slot);
            return trace;
        },
        _ensureBusyTrace(slot) {
            // Poll/hello recovery must not create a second "thinking" row
            // while assistant text is actively streaming.
            if (this._hasStreamingAssistant(slot)) return this._activeTrace(slot);
            return this._ensureTrace(slot);
        },
        _closeTrace(slot) {
            for (const trace of this._flattenTimeline(slot.turns)) {
                if (trace.role !== "trace" || !trace.running) continue;
                trace.running = false;
                trace.elapsed = trace.elapsed || (
                    trace.startedAt
                        ? ((Date.now() - trace.startedAt) / 1000).toFixed(1)
                        : null
                );
            }
        },
        _isTimelineAnchor(turn) {
            return Boolean(turn) && (
                turn.role === "visualization"
                || turn.role === "subagent_panel"
            );
        },
        // Rows carry the order they first appeared in. An interim answer folds into
        // the activity row after the tool calls that followed it, so the row sorts
        // by this to stay chronological; unseen rows slot in where they stand.
        _stampOrder(items) {
            let previous = null;
            let highest = null;
            const pending = [];
            const flush = (next) => {
                const count = pending.length;
                const low = next === null ? (highest ?? -count - 1) : (previous ?? next - count - 1);
                const high = next ?? low + count + 1;
                pending.forEach((turn, i) => { turn.order = low + (high - low) * (i + 1) / (count + 1); });
                pending.length = 0;
            };
            for (const turn of items) {
                if (typeof turn.order === "number") {
                    if (pending.length) flush(turn.order);
                    previous = turn.order;
                    highest = highest === null ? turn.order : Math.max(highest, turn.order);
                } else {
                    pending.push(turn);
                }
            }
            if (pending.length) flush(null);
        },
        _latestTurn(slot) {
            let latest = null;
            for (const turn of this._flattenTimeline(slot.turns)) {
                if (!latest || (turn.order ?? Infinity) >= (latest.order ?? Infinity)) latest = turn;
            }
            return latest;
        },
        // One exchange reads: the prompt, one activity row holding everything the
        // agent did (tool calls, thinking, interim answers, diffs, approvals,
        // notes) with its time/tokens/cost, the visualizations and sub-agent
        // panels it produced, then its latest answer; errors close the exchange.
        _layoutExchange(userTurn, items, known) {
            let final = null;
            for (const turn of items) {
                if (turn.role === "assistant" && turn.text && (!final || turn.order > final.order)) final = turn;
            }
            const activity = [], anchors = [], tail = [];
            for (const turn of items) {
                if (turn === final) continue;
                // A command the user ran is not the agent's work: it stays visible after the exchange.
                if (turn.role === "error" || turn.role === "command" || (turn.role === "assistant" && turn.streaming && !turn.text)) tail.push(turn);
                else if (this._isTimelineAnchor(turn)) anchors.push(turn);
                else activity.push(turn);
            }
            const byOrder = (a, b) => a.order - b.order;
            activity.sort(byOrder);
            anchors.sort(byOrder);
            const out = [];
            if (activity.length || userTurn.stats) {
                const id = `activity-${userTurn.id}`;
                const row = known.get(id) || { id, role: "collapse", userId: userTurn.id, open: false };
                row.childTurns = activity;
                row.stats = userTurn.stats || null;
                out.push(row);
            }
            out.push(...anchors);
            if (final) out.push(final);
            out.push(...tail);
            return out;
        },
        // Live: re-lay the exchange in flight so new activity joins its row and
        // the latest answer stays last.
        _layoutLive(slot) {
            let userIndex = -1;
            for (let i = slot.turns.length - 1; i >= 0; i -= 1) {
                if (slot.turns[i].role === "user") { userIndex = i; break; }
            }
            if (userIndex < 0) return;
            const tail = slot.turns.slice(userIndex + 1);
            const known = new Map(tail.filter(t => t.role === "collapse").map(t => [t.id, t]));
            const flat = this._flattenTimeline(tail);
            this._stampOrder(flat);
            slot.turns.splice(userIndex + 1, tail.length, ...this._layoutExchange(slot.turns[userIndex], flat, known));
        },
        // A finished answer stays readable until its successor has text; then it
        // retires into the activity row.
        _beginAssistantHandoff(slot, current, name) {
            if (!current || !current.text) return;
            const currentIndex = slot.turns.indexOf(current);
            if (currentIndex < 0) return;
            let hasPrevious = false;
            for (let index = currentIndex - 1; index >= 0; index -= 1) {
                const turn = slot.turns[index];
                if (turn.role === "user") break;
                if (turn.role === "assistant" && turn.text && !turn.streaming) {
                    turn.leaving = true;
                    hasPrevious = true;
                }
            }
            if (!hasPrevious) return;
            current.entering = true;
            if (slot.handoffTimer) clearTimeout(slot.handoffTimer);
            slot.handoffTimer = setTimeout(() => {
                slot.handoffTimer = null;
                current.entering = false;
                for (const turn of this._flattenTimeline(slot.turns)) turn.leaving = false;
                this._layoutLive(slot);
                if (!name || name === this.currentName) this.scroll();
            }, 260);
        },
        // Lays out every exchange (turn end, history load, paging). `previousTurns`
        // only supplies the activity rows' open state.
        _groupIntermediateTurns(slot, previousTurns = slot.turns) {
            const known = new Map();
            for (const turn of [...(previousTurns || []), ...slot.turns]) {
                if (turn && turn.role === "collapse") known.set(turn.id, turn);
            }
            const flat = this._flattenTimeline(slot.turns);
            this._stampOrder(flat);
            const grouped = [];
            let index = 0;
            while (index < flat.length && flat[index].role !== "user") grouped.push(flat[index++]);
            while (index < flat.length) {
                const user = flat[index];
                let next = index + 1;
                while (next < flat.length && flat[next].role !== "user") next += 1;
                grouped.push(user, ...this._layoutExchange(user, flat.slice(index + 1, next), known));
                index = next;
            }
            slot.turns = grouped;
        },
        _findById(slot, id) { return this._flattenTimeline(slot.turns).find((t) => t.id === id); },
        _lastByRole(slot, role) {
            const turns = this._flattenTimeline(slot.turns);
            for (let i = turns.length - 1; i >= 0; i--) {
                if (turns[i].role === role) return turns[i];
            }
            return null;
        },

        // ---------- user + assistant turns ---------------------------

        addUser(text, name, attachments = []) {
            text = typedText(text);
            const slot = this._slot(name);
            const previous = this._lastTurn(slot);
            const incomingIds = (attachments || []).map(item => item.attachment_id).join(",");
            const previousIds = (previous && previous.attachments || []).map(item => item.attachment_id).join(",");
            if (previous && previous.role === "user" && previous.text === text && incomingIds === previousIds) return;
            this._closeTrace(slot);
            slot.turns.push({
                id: this._id("u"),
                role: "user",
                text,
                html: renderMarkdown(text),
                streaming: false,
                attachments: attachments || [],
            });
            if (!name || name === this.currentName) this.scroll(true);
        },
        startAssistant(turn_id, name) {
            const slot = this._slot(name);
            const id = turn_id || this._id("a");
            const existing = this._findById(slot, id);
            this._closeStreamingAssistants(slot, id);
            this._closeTrace(slot);
            if (existing && existing.role === "assistant") {
                existing.streaming = true;
            } else {
                slot.turns.push({
                    id,
                    role: "assistant",
                    text: "",
                    html: "",
                    streaming: true,
                });
            }
            if (!name || name === this.currentName) this.scroll();
        },
        // Round-44 F4: streaming deltas coalesce per slot. Every SSE token
        // used to run the O(history) turn lookup, mutate text, and schedule
        // a full re-Markdown of the whole accumulated answer — O(n) per
        // token and quadratic in answer length. Deltas now accumulate in
        // slot.pendingDelta and flush at most once per 32ms window, so the
        // per-token cost is O(1) amortized and re-render cost is bounded by
        // the flush cadence rather than the provider's token rate.
        flushPendingDelta(name) {
            const slot = this._slot(name);
            if (slot.deltaTimer) {
                clearTimeout(slot.deltaTimer);
                slot.deltaTimer = null;
            }
            const pending = slot.pendingDelta;
            if (!pending) return;
            slot.pendingDelta = null;
            let t = this._findById(slot, pending.turnId);
            if (!t || t.role !== "assistant") {
                t = this._lastByRole(slot, "assistant");
                if (!t || !t.streaming) {
                    this.startAssistant(pending.turnId, name);
                    t = this._lastByRole(slot, "assistant");
                }
            }
            if (!t) return;
            this._closeStreamingAssistants(slot, t.id);
            t.streaming = true;
            const startsSuccessor = !t.text;
            t.text += pending.text;
            if (startsSuccessor && t.text) this._beginAssistantHandoff(slot, t, name);
            if (this._renderRaf) cancelAnimationFrame(this._renderRaf);
            const turnRef = t;
            // Round-47 F13: renderMarkdown() over the ENTIRE accumulated
            // text on every 32ms flush is quadratic in response length and
            // blocks the main thread on long replies. While streaming, the
            // rAF only refreshes a cheap plain-text mirror (the template
            // shows .rawText for streaming turns); ONE full markdown render
            // happens at endAssistant().
            this._renderRaf = requestAnimationFrame(() => {
                turnRef.rawText = turnRef.text;
                this._renderRaf = 0;
            });
            if (!name || name === this.currentName) this.scroll();
        },
        appendDelta(turn_id, text, name) {
            if (!text) return;
            const slot = this._slot(name);
            const safeTurnId = turn_id || "__active__";
            const pending = slot.pendingDelta;
            if (pending && pending.turnId === safeTurnId) {
                pending.text += text;
            } else {
                if (pending) this.flushPendingDelta(name);
                slot.pendingDelta = { turnId: safeTurnId, text };
            }
            if (!slot.deltaTimer) {
                slot.deltaTimer = setTimeout(() => {
                    slot.deltaTimer = null;
                    this.flushPendingDelta(name);
                }, 32);
            }
        },
        endAssistant(turn_id, name) {
            const slot = this._slot(name);
            // Round-44 F4: flush coalesced deltas BEFORE finalizing so the
            // full streamed text is present when streaming is retired.
            this.flushPendingDelta(name);
            const t = this._findById(slot, turn_id) || this._lastByRole(slot, "assistant");
            if (!t) return;
            if (this._renderRaf) { cancelAnimationFrame(this._renderRaf); this._renderRaf = 0; }
            if (this._scrollRaf) { cancelAnimationFrame(this._scrollRaf); this._scrollRaf = 0; }
            if (this._highlightRaf) { cancelAnimationFrame(this._highlightRaf); this._highlightRaf = 0; }
            t.streaming = false;
            // Round-47 F13: the full markdown render happens exactly once
            // here (was: every 32ms flush during streaming — quadratic).
            // Clear the plain-text mirror so the template switches back to
            // the rendered HTML.
            t.rawText = null;
            t.html = renderMarkdown(t.text);
            this._layoutLive(slot);
            if (!name || name === this.currentName) {
                queueMicrotask(() => requestAnimationFrame(() => {
                    enhanceRenderedTurns([t.id]);
                }));
                // Settle the view after the final reflow — but only if the
                // user is already following at the bottom (see scroll()).
                queueMicrotask(() => this.scroll());
            }
        },

        // ---------- trace events -------------------------------------

        addToolCall(toolName, args, name) {
            this.flushPendingDelta(name);
            const slot = this._slot(name);
            this._closeStreamingAssistants(slot);
            const t = this._ensureTrace(slot);
            t.events.push({
                id: this._id("ev"),
                kind: "tool_call",
                name: toolName || "(unknown)",
                args,
                jsonHtml: renderJSON(args),
                at: Date.now(),
            });
            if (!name || name === this.currentName) this.scroll();
        },
        addToolResult(toolName, text, name, cacheKey) {
            const slot = this._slot(name);
            this._closeStreamingAssistants(slot);
            const t = this._ensureTrace(slot);
            t.events.push({
                id: this._id("ev"),
                kind: "tool_result",
                name: toolName || "",
                jsonHtml: renderJSON(text),
                rawText: typeof text === "string" ? text : null,
                planBlocked: isPlanModeBlockedResult(text),
                cacheKey: cacheKey || "",
                at: Date.now(),
            });
            if (!name || name === this.currentName) this.scroll();
        },
        setLastToolResultCache(toolName, cacheKey, name) {
            const slot = this._slot(name);
            const t = this._ensureTrace(slot);
            // Find the last tool_result event matching toolName and attach cache_key.
            for (let i = t.events.length - 1; i >= 0; i--) {
                const ev = t.events[i];
                if (ev.kind === "tool_result" && (!toolName || ev.name === toolName)) {
                    ev.cacheKey = cacheKey;
                    break;
                }
            }
        },

        // --- Tool result cache popup ----------------------------------
        // Clicking a tool_result trace event that has a cacheKey opens a
        // popup showing the full cached content fetched on demand from the
        // backend cache endpoint. Keeps L5 context lean — the full result
        // is only loaded when the user explicitly clicks.
        cachePopup: { open: false, loading: false, toolName: "", cacheKey: "", result: null, error: "" },
        async openCachePopup(cacheKey, toolName) {
            if (!cacheKey) return;
            this.cachePopup = {
                open: true, loading: true, toolName: toolName || "",
                cacheKey, result: null, error: "",
            };
            try {
                const name = this.currentName || "";
                const resp = await fetch(`/api/sessions/${encodeURIComponent(name)}/cache/${encodeURIComponent(cacheKey)}`);
                if (!resp.ok) {
                    const detail = await resp.text();
                    this.cachePopup.error = `Failed (${resp.status}): ${detail}`;
                    this.cachePopup.loading = false;
                    return;
                }
                const data = await resp.json();
                this.cachePopup.result = data.result;
                this.cachePopup.loading = false;
            } catch (e) {
                this.cachePopup.error = String(e || "Network error");
                this.cachePopup.loading = false;
            }
        },
        closeCachePopup() {
            this.cachePopup.open = false;
            this.cachePopup.result = null;
            this.cachePopup.error = "";
        },
        addThinking(text, name) {
            if (!text) return;
            const slot = this._slot(name);
            this._closeStreamingAssistants(slot);
            const t = this._ensureTrace(slot);
            const last = t.events[t.events.length - 1];
            if (last && last.kind === "thinking") {
                last.text += text;
                return;
            }
            t.events.push({
                id: this._id("ev"),
                kind: "thinking",
                text: String(text),
                at: Date.now(),
            });
            if (!name || name === this.currentName) this.scroll();
        },
        addInfo(text, opts, name) {
            const slot = this._slot(name);
            if (opts && opts.standalone) {
                slot.turns.push({
                    id: this._id("i"),
                    role: "info",
                    text,
                    html: escapeHtml(text),
                });
                if (!name || name === this.currentName) this.scroll();
                return;
            }
            this._closeStreamingAssistants(slot);
            const t = this._ensureTrace(slot);
            t.events.push({
                id: this._id("ev"),
                kind: "info",
                text: String(text),
                at: Date.now(),
            });
            if (!name || name === this.currentName) this.scroll();
        },
        addDiff(filename, original, modified, name) {
            const slot = this._slot(name);
            const file = String(filename || "file");
            const unified = window.WashDiff
                ? window.WashDiff.diffContents(original || "", modified || "", { filename: file })
                : "";
            if (!unified) {
                this.addInfo(`diff proposed: ${file}`, null, name);
                return;
            }
            const stats = window.WashDiff.stats(unified);
            const turn = {
                id: this._id("df"),
                role: "diff",
                filename: file,
                unified,
                added: stats.added,
                removed: stats.removed,
                at: Date.now(),
            };
            slot.recentDiffs = [turn, ...(slot.recentDiffs || []).filter(d => d.filename !== file)].slice(0, 12);
            this._closeStreamingAssistants(slot);
            slot.turns.push(turn);
            this._layoutLive(slot);
            if (!name || name === this.currentName) this.scroll();
        },
        // Latest proposed diff whose filename matches `path` (approval preview).
        diffFor(path, name) {
            const target = String(path || "");
            if (!target) return null;
            const diffs = this._slot(name).recentDiffs || [];
            return diffs.find(d => d.filename === target
                || target.endsWith("/" + d.filename)
                || d.filename.endsWith("/" + target)) || null;
        },
        addError(text, name) {
            const slot = this._slot(name);
            this._closeTrace(slot);
            slot.turns.push({
                id: this._id("e"),
                role: "error",
                text,
                html: escapeHtml(text),
            });
            if (!name || name === this.currentName) this.scroll();
        },

        _visualizationTurn(artifact, name) {
            if (!artifact || !artifact.artifact_id) return null;
            const mime = String(artifact.mime_type || "").split(";")[0].trim().toLowerCase();
            const media = artifact.kind === "file" && artifact.display === "inline"
                ? ({ "image/png": "image", "image/jpeg": "image", "video/mp4": "video", "video/webm": "video" })[mime] || null
                : null;
            if (artifact.kind !== "visualization" && !media) return null;
            const sessionName = name || this.currentName || "";
            const artifactId = String(artifact.artifact_id);
            const encodedSession = encodeURIComponent(sessionName);
            const encodedArtifact = encodeURIComponent(artifactId);
            const height = Math.max(180, Math.min(1200, Number(artifact.height) || 480));
            return {
                id: `viz-${artifactId}`,
                role: "visualization",
                media,
                artifact: {
                    ...artifact,
                    title: artifact.title || artifact.name || "Visualization",
                    view_url: artifact.view_url ||
                        `/api/sessions/${encodedSession}/artifacts/${encodedArtifact}/view`,
                    download_url: artifact.download_url ||
                        `/api/sessions/${encodedSession}/artifacts/${encodedArtifact}/download`,
                },
                height,
            };
        },
        addVisualization(artifact, name) {
            const slot = this._slot(name);
            const turn = this._visualizationTurn(artifact, name);
            if (!turn) return;
            const historyElement = (!name || name === this.currentName)
                ? document.querySelector(".chat-history")
                : null;
            const shouldFollow = historyElement ? this._atBottom(historyElement) : true;
            const existing = slot.turns.findIndex((item) =>
                item.role === "visualization" &&
                item.artifact &&
                item.artifact.artifact_id === turn.artifact.artifact_id
            );
            if (existing >= 0) {
                slot.turns[existing] = turn;
            } else {
                // MUCLI_VISUALIZATION_TIMELINE_V2: split a live assistant at the
                // artifact boundary so later deltas render after the card.
                let insertAt = slot.turns.length;
                for (let index = slot.turns.length - 1; index >= 0; index--) {
                    const candidate = slot.turns[index];
                    if (candidate.role === "assistant" && candidate.streaming) {
                        candidate.streaming = false;
                        candidate.html = renderMarkdown(candidate.text || "");
                        candidate.id = `${candidate.id}-segment-${turn.artifact.artifact_id}`;
                        insertAt = index + 1;
                        break;
                    }
                }
                slot.turns.splice(insertAt, 0, turn);
            }
            if (!name || name === this.currentName) this.scroll(shouldFollow);
        },

        // A command the user ran (`/status`, `/mode plan`...): one row showing what was
        // run and what it returned. It never starts a model turn, so no thinking or
        // working state; it is not part of any exchange's activity.
        _pendingCommand(slot, text) {
            const turns = this._flattenTimeline(slot.turns);
            for (let i = turns.length - 1; i >= 0; i--) {
                if (turns[i].role === "command" && turns[i].running && turns[i].input === text) return turns[i];
            }
            return null;
        },
        addCommandStarted(text, name) {
            const slot = this._slot(name);
            if (this._pendingCommand(slot, text)) return;
            slot.turns.push({
                id: this._id("cmd"), role: "command", running: true, ok: true,
                input: text, command: text.split(/\s+/)[0], message: "", data: {},
                body: "", html: "", isPreformatted: false,
            });
            if (!name || name === this.currentName) this.scroll(true);
        },
        addCommandResult(result, name, text = "") {
            const slot = this._slot(name);
            const ok = !!(result && result.ok);
            const cmd = (result && result.command) || (text ? text.split(/\s+/)[0] : "/command");
            const msg = (result && result.message) || "";
            const data = (result && result.data) || {};

            let body = "";
            let preformatted = false;
            if (data.stdout || data.stderr) {
                const parts = [];
                if (data.stdout) parts.push(data.stdout.replace(/\n+$/, ""));
                if (data.stderr) parts.push(data.stderr.replace(/\n+$/, ""));
                body = parts.join("\n");
                preformatted = true;
            } else if (data.sessions) {
                const active = data.active || "";
                body = data.sessions.map(s =>
                    (s === active ? "▸ " : "  ") + s
                ).join("\n");
                preformatted = true;
            } else if (data.folders || data.staged_files) {
                const lines = [];
                if (data.folders && data.folders.length) {
                    lines.push(...data.folders.map(f => "  " + f));
                }
                if (data.staged_files && data.staged_files.length) {
                    lines.push(...data.staged_files.map(f => "  " + f));
                }
                body = lines.length ? lines.join("\n") : msg;
                preformatted = lines.length > 0;
            } else if (data.tools) {
                body = data.tools.map(t =>
                    (t.enabled ? "  " : "✗ ") + t.name
                ).join("\n");
                preformatted = true;
            } else if (msg) {
                body = msg;
            }

            const row = {
                role: "command", running: false, ok,
                input: text || cmd, command: cmd, message: msg, data,
                body, html: body ? renderMarkdown(body) : "", isPreformatted: preformatted,
            };
            const pending = text ? this._pendingCommand(slot, text) : null;
            if (pending) Object.assign(pending, row);
            else slot.turns.push({ id: this._id("cmd"), ...row });
            if (!name || name === this.currentName) this.scroll(true);
        },

        addPromptResolved(record, name) {
            const slot = this._slot(name);
            const cancelled = !!(record && record.cancelled);
            const answer = record && record.answer ? String(record.answer) : "";
            const title = record && record.title ? String(record.title) : "";
            slot.turns.push({
                id: this._id("pr"),
                role: "prompt_resolved",
                cancelled,
                // `auto`: approved without asking (YOLO). Rendered tagged
                // "auto" in sun so auto-approval stays visible (G§9.9).
                auto: !!(record && record.auto),
                target: (record && record.target) || "",
                shape: (record && record.shape) || "",
                toolName: (record && record.toolName) || "",
                title,
                titleHtml: renderMarkdownInline(title),
                answer,
                answerHtml: renderMarkdownInline(answer),
                at: Date.now(),
            });
            this._layoutLive(slot);
            if (!name || name === this.currentName) this.scroll();
        },

        // ---------- sub-agent status panel ----------------------------
        //
        // One `subagent_panel` turn per session slot, holding an `agents`
        // list upserted by `task_id`. While any agent is running the panel
        // is expanded (live tool / context / token readout); when all are
        // done it collapses to a one-line summary, expandable on click.

        _newAgentRow(task_id) {
            return {
                task_id,
                task: "", title: "", depth: 1, model: "", specialist_key: "", status: "running",
                tool_count: 0, last_tool: null,
                stuck: false, stall: false, repeat_count: 0,
                elapsed: 0, context_pct: 0, iter: 0, max_iter: 0, tokens_in: 0,
                summary: "", kill_reason: null, error: null,
                actions: [], details_open: false,
                observed_at: Date.now(),
            };
        },
        _historySubagentPanel(part) {
            if (!part || !Array.isArray(part.agents) || !part.agents.length) return null;
            const panel = {
                id: `sap-history-${String(part.batch_id || part.agents[0]?.task_id || "batch")}`,
                role: "subagent_panel",
                batch_id: String(part.batch_id || ""),
                agents: [],
                running: false,
                open: false,
                ephemeral: false,
                durable: true,
                dismissTimer: null,
            };
            for (const value of part.agents) {
                if (!value || !value.task_id) continue;
                const row = this._newAgentRow(String(value.task_id));
                const fields = { ...value };
                delete fields.actions;
                this._mergeDefined(row, fields);
                this._mergeSubagentActions(row, { actions: value.actions || [] });
                panel.agents.push(row);
            }
            panel.running = this._panelRunning(panel);
            panel.open = panel.running;
            return panel.agents.length ? panel : null;
        },
        // Each delegation batch owns one stable timeline card. Completed cards
        // remain at their original history location and can be reopened later.
        _findPanel(slot, batchId = "") {
            for (let i = slot.turns.length - 1; i >= 0; i--) {
                const turn = slot.turns[i];
                if (turn.role === "subagent_panel" && (!batchId || turn.batch_id === batchId)) return turn;
            }
            return null;
        },
        _ensurePanel(slot, batchId = "") {
            let p = this._findPanel(slot, batchId);
            if (!p) {
                p = {
                    id: this._id("sap"),
                    role: "subagent_panel",
                    batch_id: batchId || "",
                    agents: [],
                    running: false,
                    open: true,
                    ephemeral: false,
                    dismissTimer: null,
                };
                slot.turns.push(p);
            }
            return p;
        },
        _panelRunning(p) {
            return p.agents.some(a => a.status === "running" || a.status === "stuck" || a.status === "stall");
        },
        _cancelPanelDismiss(p) {
            if (!p) return;
            if (p.dismissTimer) clearTimeout(p.dismissTimer);
            p.dismissTimer = null;
        },
        _schedulePanelDismiss(p, delay = 6000) {
            if (!p || this._panelRunning(p)) return;
            if (p.agents.some(a => a.details_open)) return;
            this._cancelPanelDismiss(p);
            p.running = false;
            p.open = true;
            p.dismissTimer = setTimeout(() => {
                p.dismissTimer = null;
                if (!this._panelRunning(p) && !p.agents.some(a => a.details_open)) {
                    p.open = false;
                }
            }, delay);
        },
        _mergeDefined(target, patch) {
            for (const [key, value] of Object.entries(patch || {})) {
                if (value !== undefined) target[key] = value;
            }
            target.observed_at = Date.now();
            return target;
        },
        _mergeSubagentActions(row, patch) {
            const incoming = [];
            if (Array.isArray(patch && patch.actions)) incoming.push(...patch.actions);
            if (patch && patch.action && typeof patch.action === "object") incoming.push(patch.action);
            for (const raw of incoming) {
                const seq = Number(raw && raw.seq) || 0;
                const tool = String((raw && raw.tool) || "tool");
                if (!seq) continue;
                let action = row.actions.find(item => Number(item.seq) === seq);
                if (!action) {
                    action = { seq, tool, detail: "", status: "running", elapsed: 0, at: Date.now() / 1000 };
                    row.actions.push(action);
                }
                this._mergeDefined(action, {
                    tool,
                    detail: raw.detail !== undefined ? String(raw.detail || "") : undefined,
                    status: raw.status !== undefined ? String(raw.status || "running") : undefined,
                    elapsed: raw.elapsed !== undefined ? Number(raw.elapsed) || 0 : undefined,
                    at: raw.at !== undefined ? Number(raw.at) || action.at : undefined,
                });
            }
            row.actions.sort((left, right) => Number(left.seq) - Number(right.seq));
            if (row.actions.length > 100) row.actions.splice(0, row.actions.length - 100);
        },
        toggleSubagentDetails(panel, agent) {
            if (!panel || !agent) return;
            agent.details_open = !agent.details_open;
            const slot = this._slot(this.currentName);
            if (agent.details_open) {
                panel.open = true;
                this._cancelPanelDismiss(panel);
            } else if (!this._panelRunning(panel)) {
                this._schedulePanelDismiss(panel);
            }
        },
        upsertSubagent(name, agent) {
            const tid = agent && agent.task_id;
            if (!tid) return;
            const slot = this._slot(name);
            const batchId = agent.batch_id || "";
            const terminal = ["done", "killed", "error"].includes(agent.status);
            let p = this._findPanel(slot, batchId);
            if (!p && terminal) return;
            if (!p) p = this._ensurePanel(slot, batchId);
            let row = p.agents.find(a => a.task_id === tid);
            if (!row) {
                row = this._newAgentRow(tid);
                p.agents.push(row);
            }
            this._mergeSubagentActions(row, agent);
            const fields = { ...agent };
            delete fields.action;
            delete fields.actions;
            this._mergeDefined(row, fields);
            p.running = this._panelRunning(p);
            if (p.running) {
                p.open = true;
                this._cancelPanelDismiss(p);
            } else {
                this._schedulePanelDismiss(p);
            }
            if (!name || name === this.currentName) this.scroll();
        },
        replaceSubagentSnapshot(name, children, batchId = "") {
            const slot = this._slot(name);
            const active = (children || []).filter(child => child && child.task_id && (child.status === "running" || child.status === "stuck" || child.status === "stall"));
            let p = this._findPanel(slot, batchId);
            if (!active.length) {
                if (p) this._schedulePanelDismiss(p);
                return;
            }
            if (!p) p = this._ensurePanel(slot, batchId);
            this._cancelPanelDismiss(p);
            for (const c of active) {
                let row = p.agents.find(a => a.task_id === c.task_id);
                if (!row) {
                    row = this._newAgentRow(c.task_id);
                    p.agents.push(row);
                }
                this._mergeDefined(row, {
                    task: c.task || "",
                    title: c.title || "",
                    depth: c.depth || 1,
                    model: c.model || "",
                    specialist_key: c.specialist_key || "",
                    batch_id: c.batch_id || batchId,
                    status: c.status || "running",
                    tool_count: c.tool_count ?? 0,
                    last_tool: c.last_tool ?? null,
                    stuck: !!c.stuck,
                    stall: !!c.stall,
                    repeat_count: c.consecutive_repeats ?? 0,
                    elapsed: c.elapsed ?? 0,
                    context_pct: c.context_pct ?? 0,
                    iter: c.iter ?? 0,
                    max_iter: c.max_iter ?? 0,
                    tokens_in: c.tokens_in ?? 0,
                    actions: Array.isArray(c.actions) ? c.actions : [],
                });
                this._mergeSubagentActions(row, c);
            }
            p.running = true;
            p.open = true;
            if (!name || name === this.currentName) this.scroll();
        },
        finishSubagents(name) {
            const slot = this._slot(name);
            const p = this._lastByRole(slot, "subagent_panel");
            if (!p) return;
            p.running = this._panelRunning(p);
            if (!p.running) this._schedulePanelDismiss(p);
        },

        finishTurn(name) {
            const slot = this._slot(name);
            // Round-44 F4: never drop pending coalesced deltas on turn end.
            this.flushPendingDelta(name);
            if (slot.handoffTimer) {
                clearTimeout(slot.handoffTimer);
                slot.handoffTimer = null;
            }
            for (const turn of slot.turns) {
                turn.entering = false;
                turn.leaving = false;
            }
            this._closeStreamingAssistants(slot);
            this._closeTrace(slot);
            for (const turn of slot.turns) {
                if (turn.role === "subagent_panel" && !this._panelRunning(turn)) {
                    this._schedulePanelDismiss(turn);
                }
            }
            // Group intermediate assistant + trace turns into a collapsible
            // heading so the conversation flow reads:
            //   User → Q, ... <collapsible N responses>, Agent → Final
            this._groupIntermediateTurns(slot);
            // If a history reload was deferred while this turn was streaming
            // (SSE reconnect / session_updated from another process), the
            // turn is now saved server-side — flush it so the view shows the
            // authoritative, complete history.
            if (slot.pendingReload) {
                slot.pendingReload = false;
                this.loadHistory(name, { force: true });
            }
        },

        isBusy(name) {
            return !!(this.chats[name] && this.chats[name].busy);
        },

        // Reconcile slots with the server's busy list (hello / session poll).
        // The server is authoritative both ways: a listed session goes busy,
        // and a slot the server no longer lists is a turn that ended while
        // this tab missed its turn_complete (stream released in the
        // background, or a dropped connection) — close it and reload the
        // saved history. A slot that only just went busy is spared briefly.
        syncServerBusy(busyNames) {
            const busy = new Set(busyNames || []);
            for (const name of busy) {
                const slot = this._slot(name);
                slot.busy = true;
                // A turn is in flight on the server but the live trace may
                // not exist yet (history reload built only completed traces).
                this._ensureBusyTrace(slot);
            }
            const now = Date.now();
            for (const [name, slot] of Object.entries(this.chats)) {
                if (!slot.busy || busy.has(name)) continue;
                if (now - (slot.busySince || 0) < LOCAL_BUSY_GRACE_MS) continue;
                slot.busy = false;
                slot.pendingReload = true;   // finishTurn flushes it as a forced reload
                this.finishTurn(name);
            }
        },

        // ---------- send + history -----------------------------------

        // Are we parked at (or near) the bottom of the chat feed?
        // Terminal-style autoscroll: only follow new output when the user
        // is already at the bottom. If they scrolled up to read, leave
        // them there — don't yank them back down on every streaming delta.
        // Threshold is generous so minor layout reflows near the tail
        // (markdown re-render, code block resize) don't disable follow.
        followOutput: true,
        _atBottom(el, threshold = 120) {
            return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
        },
        onScroll(event) {
            const el = event && event.currentTarget;
            if (!el) return;
            this.followOutput = this._atBottom(el);
            this._updateActiveStage(el);
            const slot = this._slot();
            // Programmatic stage/page jumps can land at an edge. Do not turn
            // that synthetic scroll event into a second pagination request.
            if (Date.now() < slot.suppressEdgeLoadUntil) return;
            // Round-44 F3: auto-load older turns when the user scrolls near
            // the top. Guarded: one request at a time, only when the cursor
            // says more pages exist. Preserves scroll position — prepended
            // turns push content down, so restore the previous offset after
            // the DOM grows (same double-RAF settle as loadHistory).
            if (el.scrollTop < 120) {
                if (
                    slot.hasMoreTurns
                    && !slot.olderLoading
                    && !slot.busy
                    && slot.oldestLoadedIndex !== null
                    && slot.oldestLoadedIndex > 0
                ) {
                    this.loadOlder();
                }
            }
        },

        _updateActiveStage(el) {
            if (this._stageRaf) return;
            this._stageRaf = requestAnimationFrame(() => {
                this._stageRaf = 0;
                if (!el || !el.isConnected) return;
                // offsetTop is relative to each element's offsetParent, which
                // changes across responsive/product layouts. Compare viewport
                // rectangles instead: the active stage is the newest prompt
                // above the reading line inside the actual scroll viewport.
                const containerRect = el.getBoundingClientRect();
                const readingLine = containerRect.top + Math.min(180, containerRect.height * 0.32);
                let active = null;
                const stages = this.stages;
                const stageIds = new Set(stages.map(stage => stage.id));
                for (const node of el.querySelectorAll('.turn-wrap[data-turn-id]')) {
                    const id = node.dataset.turnId;
                    if (!stageIds.has(id)) continue;
                    const box = this._turnBox(node);
                    if (box.getBoundingClientRect().top <= readingLine) active = id;
                    else break;
                }
                this.activeStageId = active || (stages[0] && stages[0].id) || null;
                queueMicrotask(() => {
                    const selected = document.querySelector('.conversation-stage-link.active');
                    const list = selected?.closest('.conversation-stage-list');
                    if (!selected || !list) return;
                    const selectedTop = selected.offsetTop;
                    const selectedBottom = selectedTop + selected.offsetHeight;
                    if (selectedTop < list.scrollTop) list.scrollTop = selectedTop;
                    else if (selectedBottom > list.scrollTop + list.clientHeight) {
                        list.scrollTop = selectedBottom - list.clientHeight;
                    }
                });
            });
        },

        _turnBox(wrapper) {
            if (!wrapper) return wrapper;
            // .turn-wrap intentionally uses display:contents, so its own
            // rectangle is always 0×0. Geometry and scroll operations must
            // target the concrete element cloned by Alpine's x-if template.
            for (const child of wrapper.children) {
                if (child.tagName === 'TEMPLATE') continue;
                const rect = child.getBoundingClientRect();
                if (rect.width > 0 || rect.height > 0) return child;
            }
            return wrapper;
        },

        _setHistoryScrollTop(el, top) {
            if (!el) return;
            const slot = this._slot();
            slot.suppressEdgeLoadUntil = Date.now() + 180;
            // The base stylesheet historically enabled smooth scrolling for
            // every scrollTop write. Cursor restoration and page navigation
            // must be immediate or subsequent renders interrupt the motion.
            const previousBehavior = el.style.scrollBehavior;
            el.style.scrollBehavior = 'auto';
            el.scrollTop = Math.max(0, top);
            el.style.scrollBehavior = previousBehavior;
        },

        _afterHistoryRender(callback) {
            return new Promise(resolve => {
                queueMicrotask(() => requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                        try {
                            callback();
                        } finally {
                            resolve();
                        }
                    });
                }));
            });
        },

        _captureHistoryAnchor(el) {
            if (!el) return null;
            const containerTop = el.getBoundingClientRect().top;
            const wrapper = Array.from(el.querySelectorAll('.turn-wrap[data-turn-id]'))
                .find(item => this._turnBox(item).getBoundingClientRect().bottom >= containerTop);
            const node = this._turnBox(wrapper);
            return {
                id: wrapper?.dataset.turnId || null,
                top: node ? node.getBoundingClientRect().top : containerTop,
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
            };
        },

        _restoreHistoryAnchor(el, anchor, { accountForPrependedHeight = false } = {}) {
            if (!el || !anchor) return;
            const wrapper = anchor.id
                ? Array.from(el.querySelectorAll('.turn-wrap[data-turn-id]'))
                    .find(item => item.dataset.turnId === anchor.id)
                : null;
            const node = this._turnBox(wrapper);
            if (node) {
                // Use the browser's CURRENT scrollTop. Chromium may have
                // partially applied native overflow anchoring before this
                // callback; adding the visual delta is correct either way.
                this._setHistoryScrollTop(
                    el,
                    el.scrollTop + node.getBoundingClientRect().top - anchor.top,
                );
                return;
            }
            const heightDelta = accountForPrependedHeight
                ? Math.max(0, el.scrollHeight - anchor.scrollHeight)
                : 0;
            this._setHistoryScrollTop(
                el,
                Math.min(
                    anchor.scrollTop + heightDelta,
                    Math.max(0, el.scrollHeight - el.clientHeight),
                ),
            );
        },

        _scrollToRenderedTurn(el, id) {
            if (!el || !id) return false;
            const wrapper = Array.from(el.querySelectorAll('.turn-wrap[data-turn-id]'))
                .find(item => item.dataset.turnId === id);
            if (!wrapper) return false;
            const node = this._turnBox(wrapper);
            const slot = this._slot();
            slot.suppressEdgeLoadUntil = Date.now() + 180;
            const previousBehavior = el.style.scrollBehavior;
            el.style.scrollBehavior = 'auto';
            // Let the browser resolve the actual nested scroll container,
            // then apply the timeline's reading offset. This is more robust
            // than reconstructing scrollTop from viewport rectangles across
            // the responsive/product layouts.
            node.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'auto' });
            el.scrollTop = Math.max(0, el.scrollTop - 28);
            el.style.scrollBehavior = previousBehavior;
            return true;
        },

        jumpToStage(id) {
            const el = document.querySelector('.chat-history');
            if (!this._scrollToRenderedTurn(el, id)) return;
            this.followOutput = false;
            this.activeStageId = id;
            this._updateActiveStage(el);
            // Alpine/MathJax may finish a pending layout pass in the same
            // frame. Re-assert the selected checkpoint once after layout.
            requestAnimationFrame(() => {
                if (this.activeStageId === id) this._scrollToRenderedTurn(el, id);
            });
        },

        _flattenTimeline(items) {
            const flattened = [];
            for (const item of items || []) {
                if (item && item.role === "collapse") {
                    flattened.push(...this._flattenTimeline(item.childTurns || []));
                } else if (item) {
                    flattened.push(item);
                }
            }
            return flattened;
        },

        _timelineRange(items, startIndex, endIndex) {
            return this._flattenTimeline(items).filter(item => (
                !Number.isInteger(item.historyIndex)
                || (item.historyIndex >= startIndex && item.historyIndex < endIndex)
            ));
        },

        async _fetchCheckpointBatch(target, beforeIndex = null) {
            let cursor = Number.isInteger(beforeIndex) ? beforeIndex : null;
            let firstResponse = null;
            let lastResponse = null;
            let turns = [];
            const checkpointIndexes = new Set();

            for (
                let page = 0;
                page < WEB_HISTORY_CHECKPOINT_SCAN_PAGES
                    && checkpointIndexes.size < WEB_HISTORY_CHECKPOINT_BATCH;
                page += 1
            ) {
                const remaining = WEB_HISTORY_CHECKPOINT_BATCH - checkpointIndexes.size;
                const params = new URLSearchParams({
                    limit_turns: String(WEB_HISTORY_PAGE_TURNS),
                    checkpoint_count: String(remaining),
                });
                if (cursor !== null) params.set("before_index", String(cursor));
                if (target) params.set("session_name", target);
                const response = await fetch(`/api/sessions/current/history?${params}`);
                const data = await response.json();
                if (!response.ok) {
                    throw new Error(data.detail || `history request failed (${response.status})`);
                }
                if (!firstResponse) firstResponse = data;
                lastResponse = data;
                const pageTurns = Array.isArray(data.turns) ? data.turns : [];
                turns = [...pageTurns, ...turns];
                for (const turn of pageTurns) {
                    if (turn.role === "user" && Number.isInteger(turn.index)) {
                        checkpointIndexes.add(turn.index);
                    }
                }
                const nextCursor = data.start_index ?? 0;
                if (!pageTurns.length || nextCursor <= 0 || nextCursor === cursor) {
                    cursor = nextCursor;
                    break;
                }
                cursor = nextCursor;
            }

            const base = firstResponse || lastResponse || {};
            return {
                ...base,
                turns,
                start_index: lastResponse?.start_index ?? base.start_index ?? 0,
                window_end: firstResponse?.window_end ?? base.window_end ?? 0,
            };
        },

        async _historyTurnsToTimeline(historyTurns, sessionKey) {
            const rebuiltTurns = [];
            let historyChunkIndex = 0;
            for (const turn of historyTurns || []) {
                // Markdown/JSON conversion is CPU-heavy. Yield between small
                // batches so navigation, input, interrupts, and SSE stay live.
                if (historyChunkIndex > 0 && historyChunkIndex % 8 === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
                historyChunkIndex += 1;
                let partIndex = 0;
                const ensureHistoryTrace = () => {
                    // Provider messages are storage boundaries, not visual
                    // boundaries. Consecutive calls/results/thinking belong
                    // to one trace, just as they do during live streaming.
                    const previous = rebuiltTurns[rebuiltTurns.length - 1];
                    if (previous?.role === "trace") return previous;
                    const trace = {
                        id: `h-tr-${turn.index}-${partIndex}`,
                        role: "trace",
                        events: [],
                        open: false,
                        running: false,
                        startedAt: 0,
                        elapsed: null,
                        historyIndex: turn.index,
                    };
                    rebuiltTurns.push(trace);
                    return trace;
                };

                for (const part of turn.parts || []) {
                    const stablePartIndex = partIndex++;
                    if (
                        part.type === "text"
                        && (turn.role === "user" || turn.role === "assistant")
                    ) {
                        rebuiltTurns.push({
                            id: `h-${turn.index}-${stablePartIndex}`,
                            role: turn.role,
                            text: turn.role === "user" ? typedText(part.text) : part.text,
                            html: renderMarkdown(turn.role === "user" ? typedText(part.text) : part.text),
                            streaming: false,
                            attachments: [],
                            historyIndex: turn.index,
                            stats: turn.role === "user" ? (turn.stats || null) : null,
                        });
                    } else if (part.type === "attachment" && turn.role === "user") {
                        let targetMessage = null;
                        for (let i = rebuiltTurns.length - 1; i >= 0; i -= 1) {
                            const candidate = rebuiltTurns[i];
                            if (candidate.role === "user" && candidate.historyIndex === turn.index) {
                                targetMessage = candidate;
                                break;
                            }
                        }
                        if (!targetMessage) {
                            targetMessage = {
                                id: `h-${turn.index}-${stablePartIndex}`,
                                role: "user",
                                text: "",
                                html: "",
                                streaming: false,
                                attachments: [],
                                historyIndex: turn.index,
                                stats: turn.stats || null,
                            };
                            rebuiltTurns.push(targetMessage);
                        }
                        if (part.attachment && part.attachment.attachment_id) {
                            targetMessage.attachments.push(part.attachment);
                        }
                    } else if (part.type === "thinking") {
                        ensureHistoryTrace().events.push({
                            id: `h-ev-${turn.index}-${stablePartIndex}`,
                            kind: "thinking",
                            text: String(part.text || ""),
                            at: 0,
                        });
                    } else if (part.type === "tool_call") {
                        ensureHistoryTrace().events.push({
                            id: `h-ev-${turn.index}-${stablePartIndex}`,
                            kind: "tool_call",
                            name: part.tool_name || "(unknown)",
                            args: part.tool_args,
                            jsonHtml: renderJSON(part.tool_args),
                            at: 0,
                        });
                    } else if (part.type === "visualization") {
                        const visualization = this._visualizationTurn(part.artifact, sessionKey);
                        if (visualization && !rebuiltTurns.some(item =>
                            item.role === "visualization"
                            && item.artifact?.artifact_id === visualization.artifact.artifact_id
                        )) {
                            rebuiltTurns.push({ ...visualization, historyIndex: turn.index });
                        }
                    } else if (part.type === "tool_result") {
                        ensureHistoryTrace().events.push({
                            id: `h-ev-${turn.index}-${stablePartIndex}`,
                            kind: "tool_result",
                            name: part.tool_name || "",
                            jsonHtml: renderJSON(part.preview),
                            rawText: typeof part.preview === "string" ? part.preview : null,
                            planBlocked: isPlanModeBlockedResult(part.preview),
                            at: 0,
                        });
                        const visualization = this._visualizationTurn(part.artifact, sessionKey);
                        if (visualization && !rebuiltTurns.some(item =>
                            item.role === "visualization"
                            && item.artifact?.artifact_id === visualization.artifact.artifact_id
                        )) {
                            rebuiltTurns.push({ ...visualization, historyIndex: turn.index });
                        }
                    } else if (part.type === "subagent_panel") {
                        const panel = this._historySubagentPanel(part);
                        if (panel && !rebuiltTurns.some(item =>
                            item.role === "subagent_panel" && item.batch_id === panel.batch_id
                        )) {
                            rebuiltTurns.push({ ...panel, historyIndex: turn.index });
                        }
                    }
                }
            }
            return rebuiltTurns;
        },

        // Fetch enough bounded raw pages to discover five older user prompts,
        // then prepend them as one checkpoint batch. A long tool-heavy agent
        // run can span many raw messages; stopping after one raw page made the
        // first ^ click appear to do nothing.
        async loadOlder(name, { navigate = false } = {}) {
            const target = name || this.currentName;
            const slot = this._slot(target);
            if (
                slot.olderLoading
                || !slot.hasMoreTurns
                || slot.busy
                || slot.oldestLoadedIndex === null
                || slot.oldestLoadedIndex <= 0
            ) return;
            slot.olderLoading = true;
            // Round-45 F2: capture the reload generation AND the cursor at
            // request time. A loadHistory() that completes while this page
            // is in flight bumps historyFetchGen and resets the timeline to
            // the newest tail — a late older-page response must not commit
            // against that replaced timeline or mutate the reset cursors.
            const fetchGen = slot.historyFetchGen || 0;
            const beforeIndex = slot.oldestLoadedIndex;
            try {
                const data = await this._fetchCheckpointBatch(target, beforeIndex);
                const skey = target || data.name || null;
                // Session changed while in flight — drop the page.
                if ((skey || "__default__") !== (target || this.currentName || "__default__")) return;
                const dst = this._slot(skey);
                if (!dst.historyHydrated) return;
                // Round-45 F2: a full reload started/finished while this
                // page was in flight — the timeline it would prepend to no
                // longer exists. Drop the stale page wholesale.
                if ((dst.historyFetchGen || 0) !== fetchGen) return;
                // The cursor moved (another older page landed first) — this
                // response is stale; drop it.
                if (dst.oldestLoadedIndex !== beforeIndex) return;
                const el = document.querySelector(".chat-history");
                const anchor = this._captureHistoryAnchor(el);
                const olderTurns = await this._historyTurnsToTimeline(data.turns, skey);
                // Cooperative yields allow a reload or another page request
                // to win while this page is being converted. Revalidate both
                // guards before mutating cursors or the rendered timeline.
                if ((dst.historyFetchGen || 0) !== fetchGen) return;
                if (dst.oldestLoadedIndex !== beforeIndex) return;
                const previousTurns = dst.turns;
                const newStart = data.start_index ?? beforeIndex;
                const combinedEnd = dst.windowEndIndex ?? beforeIndex;
                const merged = [...olderTurns, ...this._flattenTimeline(previousTurns)];
                const navigationTarget = [...olderTurns].reverse().find(
                    turn => turn.role === 'user',
                );
                // Keep every explicitly loaded checkpoint available so every
                // dot remains a real backward/forward navigation target.
                dst.turns = this._timelineRange(merged, newStart, combinedEnd);
                this._groupIntermediateTurns(dst, previousTurns);
                dst.oldestLoadedIndex = newStart;
                dst.windowEndIndex = combinedEnd;
                dst.totalHistoryTurns = data.total_turns ?? dst.totalHistoryTurns;
                dst.hasMoreTurns = newStart > 0;
                if (!target || target === this.currentName) {
                    await this._afterHistoryRender(() => {
                        if ((dst.historyFetchGen || 0) !== fetchGen) return;
                        if (dst.oldestLoadedIndex !== newStart) return;
                        const historyEl = document.querySelector(".chat-history");
                        if (!historyEl) return;
                        if (!navigate || !this._scrollToRenderedTurn(
                            historyEl,
                            navigationTarget?.id,
                        )) {
                            this._restoreHistoryAnchor(historyEl, anchor, {
                                accountForPrependedHeight: true,
                            });
                        }
                        this._updateActiveStage(historyEl);
                        enhanceHistoryRange(newStart, beforeIndex);
                    });
                }
            } catch (err) {
                console.error("history-older", err);
            } finally {
                slot.olderLoading = false;
            }
        },
        isSlashCommand(text) {
            return /^\/[A-Za-z][\w-]*/.test((text || "").trim());
        },
        canSend(text) {
            const trimmed = (text || "").trim();
            const hasAttachments = Alpine.store("attachments").selectedIds(this.currentName).length > 0;
            if (!trimmed && !hasAttachments) return false;
            // While the model works, text is queued as an interim message; attachments wait.
            return !this.busy || this.isSlashCommand(trimmed) || !hasAttachments;
        },
        scroll(force = false) {
            if (this._scrollRaf) return;
            this._scrollRaf = requestAnimationFrame(() => {
                this._scrollRaf = 0;
                const el = document.querySelector(".chat-history");
                if (!el) return;
                // followOutput is the persistent scroll-lock state, updated
                // by onScroll. force bypasses it (send, session switch, etc.).
                if (!force && !this.followOutput) return;
                el.scrollTop = el.scrollHeight;
            });
        },
        async send(text) {
            text = (text || "").trim();
            const name = this.currentName;
            const attachmentStore = Alpine.store("attachments");
            const selected = attachmentStore.selectedItems(name);
            if (!text && selected.length === 0) return;
            if (!text) text = "Please review the attached document(s).";
            const slot = this._slot(name);
            const isCommand = this.isSlashCommand(text);
            if (isCommand && selected.length) {
                this.addError("Attachments cannot be sent with slash commands.", name);
                return false;
            }
            if (slot.busy && !isCommand) return this.queueInterim(text, name);
            this.followOutput = true;   // user sent → re-engage scroll-lock
            if (isCommand) this.addCommandStarted(text, name);
            else this.addUser(text, name, selected);
            // A command can be submitted alongside an active turn. Do not
            // toggle the slot's existing busy state; the server handles the
            // command path independently of normal turn submission.
            if (!isCommand) {
                slot.busy = true;
                slot.busySince = Date.now();
            }
            try {
                const resp = await fetch("/api/chat/send", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        text,
                        session_name: name,
                        attachment_ids: selected.map(item => item.attachment_id),
                    }),
                });
                if (resp.status === 409) {
                    this.addError("A turn is already in flight.", name);
                    if (!isCommand) slot.busy = false;
                } else if (resp.ok) {
                    if (!isCommand) attachmentStore.clearSelected(name);
                } else if (!resp.ok) {
                    const data = await resp.json().catch(() => ({}));
                    const detail = data.detail || `send failed (${resp.status})`;
                    if (isCommand) this.addCommandResult({ ok: false, message: detail }, name, text);
                    else { this.addError(detail, name); slot.busy = false; }
                }
            } catch (err) {
                if (isCommand) this.addCommandResult({ ok: false, message: `Network error: ${err}` }, name, text);
                else { this.addError(`Network error: ${err}`, name); slot.busy = false; }
            }
            return true;
        },
        // A message sent while the model works waits and joins the turn at its next step.
        async queueInterim(text, name) {
            const slot = this._slot(name);
            try {
                const resp = await fetch("/api/chat/send", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ text, session_name: name }),
                });
                const data = await resp.json().catch(() => ({}));
                if (!resp.ok) { this.addError(data.detail || `send failed (${resp.status})`, name); return false; }
                if (data.queued && data.interim) this._addQueued(slot, data.interim);
                else if (data.accepted) { this.addUser(text, name); slot.busy = true; slot.busySince = Date.now(); }
                this.followOutput = true;
                return true;
            } catch (err) {
                this.addError(`Network error: ${err}`, name);
                return false;
            }
        },
        _addQueued(slot, item) {
            if (!item || !item.id || slot.queued.some(q => q.id === item.id)) return;
            slot.queued.push({ id: item.id, text: typedText(item.text) });
        },
        // Delivered interim messages become ordinary user messages in the transcript.
        _interimDelivered(name, items) {
            const slot = this._slot(name);
            for (const item of items || []) {
                const queued = slot.queued.find(q => q.id === item.id);
                slot.queued = slot.queued.filter(q => q.id !== item.id);
                this.addUser(queued ? queued.text : String(item.text || ""), name);
            }
        },
        async cancelQueued(id, name = this.currentName) {
            const slot = this._slot(name);
            try {
                const resp = await fetch(`/api/chat/interim/${encodeURIComponent(id)}?session_name=${encodeURIComponent(name || "")}`, { method: "DELETE" });
                if (resp.ok || resp.status === 404) slot.queued = slot.queued.filter(q => q.id !== id);
                if (resp.status === 404) Alpine.store("toast").show("Already delivered to the model", "info");
            } catch (e) {
                console.error("cancel interim", e);
            }
        },
        async interrupt() {
            const name = this.currentName;
            try {
                const r = await fetch("/api/chat/interrupt", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ session_name: name }),
                });
                const d = await r.json();
                if (d.ok) {
                    Alpine.store("toast").show("Interrupted — type /continue to resume or enter a new prompt", "info");
                }
            } catch (e) {
                console.error("interrupt", e);
            }
        },
        // Reload a session's history now, even while its turn runs: this tab missed live
        // events (dropped stream, partial replay), and waiting for the turn to end would leave
        // the working steps stale. Answer text still streaming isn't saved yet, so that reload
        // waits for the answer to end (assistant_end).
        async resyncLive(name) {
            const target = name || this.currentName;
            const slot = this._slot(target);
            if (!slot.busy) return this.loadHistory(target);
            if (this._hasStreamingAssistant(slot)) {
                slot.resyncAfterStream = true;
                return;
            }
            await this.loadHistory(target, { force: true, resync: true });
            if (slot.busy) this._ensureBusyTrace(slot);
        },
        async loadHistory(name, { force = false } = {}) {
            const target = name || this.currentName;
            // Resolve the slot for the busy check. _slot() creating it is
            // harmless (it just holds the busy/pendingReload flags).
            const slot = this._slot(target);
            // Defer mid-stream reloads: an in-flight assistant turn isn't on
            // the server yet, so `slot.turns = []` + rebuild would drop the
            // streamed text and leave only the tail in a fresh turn. Wait
            // for the turn to complete, then flush via finishTurn.
            if (!force && slot.busy) {
                slot.pendingReload = true;
                return;
            }
            // Round-16 F21: per-slot fetch generation. Reconnect, SSE
            // session_updated, and panel refreshes can each start a history
            // fetch; network reordering can then let a SLOWER older
            // response commit over a newer reload and regress the visible
            // transcript. Each new request bumps the counter; a response
            // whose generation is no longer current is dropped.
            slot.historyFetchGen = (slot.historyFetchGen || 0) + 1;
            const fetchGen = slot.historyFetchGen;
            slot.historyLoading = true;
            let spinnerSlot = slot;
            try {
                const data = await this._fetchCheckpointBatch(target);
                // Round-16 F21: a newer request for this slot started while
                // we were in flight — drop this stale response wholesale.
                if (slot.historyFetchGen !== fetchGen) return;
                // At boot, target may be null (currentName is unset until
                // sessions.load() runs). Re-key by the server's returned
                // name so the history lands where the proxy getters will
                // look once sessions.load syncs currentName.
                const skey = target || data.name || null;
                const dst = this._slot(skey);
                if (dst !== slot) {
                    dst.historyLoading = true;
                    spinnerSlot = dst;
                }
                if (!this.currentName && data.name) this.currentName = data.name;
                // Nothing changed since this slot was last rendered (the usual
                // case when switching back to a session): keep the transcript
                // on screen instead of re-rendering every message.
                const signature = historySignature(data);
                if (dst.historyHydrated && !dst.busy
                    && dst.historySignature === signature
                    && (dst.turns || []).length === dst.historyRenderedLength) {
                    dst.pendingReload = false;
                    return;
                }
                // Build the page outside Alpine reactivity and replace it once.
                const rebuiltTurns = await this._historyTurnsToTimeline(data.turns, skey);
                // The cooperative yields above permit a newer refresh to
                // start. Never let this older conversion overwrite it.
                if (slot.historyFetchGen !== fetchGen) return;
                dst.pendingReload = false;
                // Round-44 F3: a full reload holds the newest tail again.
                dst.oldestLoadedIndex = data.start_index ?? null;
                dst.windowEndIndex = data.window_end ?? null;
                dst.totalHistoryTurns = data.total_turns ?? 0;
                dst.hasMoreTurns = (data.start_index ?? 0) > 0;
                const liveHistoryElement = (!name || name === this.currentName)
                    ? document.querySelector(".chat-history")
                    : null;
                const shouldFollowHistory = !dst.historyHydrated
                    || (liveHistoryElement ? this._atBottom(liveHistoryElement) : true);
                const anchor = this._captureHistoryAnchor(liveHistoryElement);
                const previousTurns = dst.turns;
                dst.turns = rebuiltTurns;
                this._groupIntermediateTurns(dst, previousTurns);
                dst.historyHydrated = true;
                dst.historySignature = signature;
                dst.historyRenderedLength = (dst.turns || []).length;
                if (!name || name === this.currentName) {
                    await this._afterHistoryRender(() => {
                        if (slot.historyFetchGen !== fetchGen) return;
                        const el = document.querySelector(".chat-history");
                        if (!el) return;
                        if (shouldFollowHistory) {
                            this._setHistoryScrollTop(el, el.scrollHeight);
                        } else {
                            this._restoreHistoryAnchor(el, anchor);
                        }
                        this._updateActiveStage(el);
                        enhanceHistoryRange(
                            data.start_index ?? 0,
                            data.window_end ?? data.total_turns ?? 0,
                        );
                    });
                }
            } catch (err) {
                console.error("history", err);
            } finally {
                // A stale request must not hide the spinner owned by a newer
                // refresh for this session.
                if (slot.historyFetchGen === fetchGen) slot.historyLoading = false;
                if (spinnerSlot !== slot && slot.historyFetchGen === fetchGen) {
                    spinnerSlot.historyLoading = false;
                }
            }
        },
    });


    Alpine.store("attachments", {
        itemsBySession: {},
        selectedBySession: {},
        loading: false,
        uploading: false,
        _name(name) { return name || Alpine.store("chat").currentName || ""; },
        items(name) { return this.itemsBySession[this._name(name)] || []; },
        selectedIds(name) { return this.selectedBySession[this._name(name)] || []; },
        selectedItems(name) {
            const ids = new Set(this.selectedIds(name));
            return this.items(name).filter(item => ids.has(item.attachment_id));
        },
        async load(name) {
            const sessionName = this._name(name);
            if (!sessionName) return;
            this.loading = true;
            try {
                const r = await fetch(`/api/sessions/${encodeURIComponent(sessionName)}/attachments`, { cache: "no-store" });
                const data = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(data.detail || `attachments failed (${r.status})`);
                this.itemsBySession[sessionName] = data.attachments || [];
                const valid = new Set(this.itemsBySession[sessionName].map(item => item.attachment_id));
                this.selectedBySession[sessionName] = this.selectedIds(sessionName).filter(id => valid.has(id));
            } catch (error) {
                Alpine.store("toast").show(String(error), "error");
            } finally {
                this.loading = false;
            }
        },
        toggle(item, name) {
            const sessionName = this._name(name);
            const ids = [...this.selectedIds(sessionName)];
            const index = ids.indexOf(item.attachment_id);
            if (index >= 0) ids.splice(index, 1); else ids.push(item.attachment_id);
            this.selectedBySession[sessionName] = ids;
        },
        removeSelected(attachmentId, name) {
            const sessionName = this._name(name);
            this.selectedBySession[sessionName] = this.selectedIds(sessionName).filter(id => id !== attachmentId);
        },
        clearSelected(name) { this.selectedBySession[this._name(name)] = []; },
        isSelected(item, name) { return this.selectedIds(name).includes(item.attachment_id); },
        async uploadFiles(fileList, name) {
            const sessionName = this._name(name);
            const files = Array.from(fileList || []);
            if (!sessionName || !files.length) return;
            this.uploading = true;
            try {
                const selected = new Set(this.selectedIds(sessionName));
                for (const file of files) {
                    const form = new FormData();
                    form.append("file", file, file.name);
                    const r = await fetch(`/api/sessions/${encodeURIComponent(sessionName)}/attachments`, { method: "POST", body: form });
                    const data = await r.json().catch(() => ({}));
                    if (!r.ok) throw new Error(data.detail || `upload failed (${r.status})`);
                    if (data.attachment?.attachment_id) selected.add(data.attachment.attachment_id);
                }
                await this.load(sessionName);
                this.selectedBySession[sessionName] = Array.from(selected);
            } catch (error) {
                Alpine.store("toast").show(String(error), "error", 6000);
            } finally {
                this.uploading = false;
            }
        },
        async remove(item, name) {
            const sessionName = this._name(name);
            const r = await fetch(`/api/sessions/${encodeURIComponent(sessionName)}/attachments/${encodeURIComponent(item.attachment_id)}`, { method: "DELETE" });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
                Alpine.store("toast").show(data.detail || `delete failed (${r.status})`, "error");
                return;
            }
            this.removeSelected(item.attachment_id, sessionName);
            await this.load(sessionName);
        },
    });

    // The sidebar's "…" menu: the button that opened it (focus returns there) and what a
    // name prompt does when saved. Kept outside the store: DOM nodes and callbacks aren't state.
    let _menuAnchor = null;
    let _menuNamed = null;

    Alpine.store("sessions", {
        list: [],
        current: null,
        loaded: [],     // names currently resident in daemon memory
        busy: [],       // names with a turn in flight (server-side)
        outcomes: {},   // name → {status: completed|error|interrupted, error, at}: how the last turn ended
        unseen: {},     // name → true: a background session finished a turn you have not looked at
        async load() {
            const startedAt = performance.now();
            const [r] = await Promise.all([fetch("/api/sessions"), this.loadFolders()]);
            const data = await r.json();
            this.list = data.sessions || [];
            // A list requested before a switch settled still names the old
            // session as current; it must not pull focus back.
            if (this._switchingTo) this.current = this._switchingTo;
            else if (startedAt >= (this._switchedAt || 0)) this.current = data.current;
            this.loaded = data.loaded || [];
            this.busy = data.busy || [];
            this.outcomes = { ...(data.outcomes || {}), ...this._liveOutcomes() };
            const chat = Alpine.store("chat");
            // Server busy is authoritative: shows "generating" after a
            // refresh mid-turn and ends turns whose turn_complete was missed.
            chat.syncServerBusy(this.busy);
            // First load — sync the chat store's focus pointer.
            if (!chat.currentName && this.current) chat.focus(this.current);
        },
        isLoaded(name) { return (this.loaded || []).includes(name); },
        // How long ago a session or thread last changed, so old conversations stand out.
        // Same format as the Android app: just now, 5m, 3h, 3d, 2w, 4mo, 1y ago.
        relativeTime(ts, now = Date.now() / 1000) {
            if (!ts) return "";
            const s = Math.max(0, Math.round(now - Number(ts)));
            if (s < 45) return "just now";
            if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
            if (s < 86400) return `${Math.round(s / 3600)}h ago`;
            const days = Math.floor(s / 86400);
            if (days < 14) return `${days}d ago`;
            if (days < 60) return `${Math.floor(days / 7)}w ago`;
            if (days < 365) return `${Math.floor(days / 30)}mo ago`;
            return `${Math.floor(days / 365)}y ago`;
        },
        // Last message from the person or the agent (older servers only send the file time).
        activeAt(s) { return s ? (s.last_active_unix || s.modified_unix || 0) : 0; },
        when(s) { return this.relativeTime(this.activeAt(s)); },
        // Sessions with their threads: a thread lists beneath its group's
        // root session (the server's thread_parent), never as a session.
        get tree() {
            const byName = new Map((this.list || []).map(s => [s.name, { ...s, threads: [] }]));
            const roots = [];
            for (const s of byName.values()) {
                const parent = s.thread_parent && byName.get(s.thread_parent);
                if (parent) parent.threads.push(s); else roots.push(s);
            }
            const created = (a, b) => (a.thread_created_at || 0) - (b.thread_created_at || 0);
            for (const s of roots) s.threads = this.inListOrder(s.threads, created);
            return this.inListOrder(roots);
        },
        // The order sessions and threads were dragged into (mu/session/groups.py). Names never
        // dragged (new sessions) come first, in the list's own order.
        listOrder: [],
        inListOrder(items, fallback = null) {
            const rank = new Map(this.listOrder.map((name, i) => [name, i]));
            const at = s => (rank.has(s.name) ? rank.get(s.name) : -1);
            return items.map((s, i) => [s, i])
                .sort((a, b) => (at(a[0]) - at(b[0])) || (fallback ? fallback(a[0], b[0]) : 0) || (a[1] - b[1]))
                .map(pair => pair[0]);
        },
        // Sidebar families for a filter: each session with its threads. A
        // session shows when it or one of its threads matches; a match on the
        // session keeps all its threads, otherwise only the matching ones.
        families(q = "") {
            const needle = String(q || "").trim().toLowerCase();
            const hit = s => !needle || s.name.toLowerCase().includes(needle)
                || String(s.thread_title || "").toLowerCase().includes(needle);
            return this.tree.flatMap(s => {
                if (hit(s)) return [s];
                const threads = s.threads.filter(hit);
                return threads.length ? [{ ...s, threads }] : [];
            });
        },
        // The sidebar's two groups: loaded families first, then the rest. A family is loaded
        // when its session or any of its threads is in memory, so a live thread never hides
        // under an unloaded parent. Empty groups are omitted.
        groups(q = "") {
            const loaded = new Set(this.loaded || []);
            const live = f => !!f.is_loaded || loaded.has(f.name)
                || (f.threads || []).some(t => t.is_loaded || loaded.has(t.name));
            const { active, archived } = this.splitArchived(this.families(q));
            // Sessions in a person-made group list there (folderRows), not here.
            const loose = active.filter(f => !this.folderOf(f));
            return [
                { key: "loaded", label: "Loaded", families: loose.filter(live) },
                { key: "unloaded", label: "Not loaded", families: loose.filter(f => !live(f)) },
                { key: "archived", label: "Archive", families: archived },
            ].filter(g => g.families.length);
        },
        // Archived conversations leave the active groups but keep their shape: an archived
        // session takes its threads with it; a thread archived on its own lists under its
        // session's name in Archive while the session stays active.
        splitArchived(families) {
            const active = [];
            const archived = [];
            for (const f of families) {
                if (f.archived_at) { archived.push(f); continue; }
                const threads = f.threads || [];
                const kept = threads.filter(t => !t.archived_at);
                const gone = threads.filter(t => t.archived_at);
                active.push(gone.length ? { ...f, threads: kept } : f);
                if (gone.length) archived.push({ ...f, threads: gone, archive_holder: true });
            }
            // Most recently archived first.
            const when = f => Math.max(Number(f.archived_at) || 0, ...(f.threads || []).map(t => Number(t.archived_at) || 0));
            archived.sort((a, b) => when(b) - when(a));
            return { active, archived };
        },
        // The same, flat, in sidebar order: a session with its threads directly below.
        rows(q = "") {
            const grouped = this.folderRows(q, true).filter(r => r.kind === "family").map(r => r.family);
            return [...grouped, ...this.groups(q).flatMap(g => g.families)].flatMap(s => [s, ...s.threads]);
        },
        // Person-made groups (mu/session/groups.py): folders that nest and hold sessions; a
        // session's threads go with it. They only organise the list.
        folders: [],
        members: {},
        async loadFolders() {
            try {
                const r = await fetch("/api/session-groups");
                if (!r.ok) return;
                const data = await r.json();
                this.folders = data.groups || [];
                this.members = data.members || {};
                this.listOrder = data.order || [];
            } catch (e) { /* the list still renders ungrouped */ }
        },
        folderOf(family) {
            const id = family && (this.members || {})[family.name];
            return id && this.folders.some(g => g.id === id) ? id : null;
        },
        folderChildren(parent) {
            return this.folders.filter(g => (g.parent || null) === (parent || null));
        },
        folderDepth(id) {
            let depth = 0;
            for (let g = this.folders.find(x => x.id === id); g && g.parent; depth++) {
                g = this.folders.find(x => x.id === g.parent);
            }
            return depth;
        },
        // The folder tree in sidebar order: each folder, then its sub-folders, then its
        // sessions. A closed folder hides what is inside it unless `all`; a filter shows only
        // folders that hold a match, opened.
        folderRows(q = "", all = false) {
            const filtering = !!String(q || "").trim();
            const { active } = this.splitArchived(this.families(q));
            const inFolder = new Map();
            for (const f of active) {
                const id = this.folderOf(f);
                if (id) inFolder.set(id, [...(inFolder.get(id) || []), f]);
            }
            const count = id => (inFolder.get(id) || []).length
                + this.folderChildren(id).reduce((n, g) => n + count(g.id), 0);
            const rows = [];
            const walk = (parent, depth) => {
                for (const folder of this.folderChildren(parent)) {
                    if (filtering && !count(folder.id)) continue;
                    const open = filtering || this.isFolderOpen(folder.id);
                    rows.push({ kind: "folder", key: "g:" + folder.id, folder, depth, open });
                    if (!open && !all) continue;
                    walk(folder.id, depth + 1);
                    for (const family of inFolder.get(folder.id) || []) {
                        rows.push({ kind: "family", key: "s:" + family.name, family, depth: depth + 1 });
                    }
                }
            };
            walk(null, 0);
            return rows;
        },
        foldersOpen: (() => {
            try { return JSON.parse(localStorage.getItem("mucli-session-folders") || "{}") || {}; }
            catch (e) { return {}; }
        })(),
        isFolderOpen(id) { return (this.foldersOpen || {})[id] !== false; },
        toggleFolder(id) {
            this.foldersOpen = { ...this.foldersOpen, [id]: !this.isFolderOpen(id) };
            try { localStorage.setItem("mucli-session-folders", JSON.stringify(this.foldersOpen)); }
            catch (e) { /* private mode */ }
        },
        async _folderCall(method, url, body) {
            let token = "";
            try { token = (await (await fetch("/api/csrf", { credentials: "same-origin" })).json()).token || ""; }
            catch (e) { /* the server answers with the reason */ }
            const r = await fetch(url, {
                method,
                credentials: "same-origin",
                headers: { "Content-Type": "application/json", "x-mucli-csrf": token },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
                Alpine.store("toast").show(data.detail || `Group change failed (${r.status})`, "error", 6000);
                return null;
            }
            if (data.groups) { this.folders = data.groups; this.members = data.members || {}; }
            if (Array.isArray(data.order)) this.listOrder = data.order;
            return data;
        },
        createFolder(name, parent = null, sessions = []) {
            return this._folderCall("POST", "/api/session-groups", { name, parent, sessions });
        },
        renameFolder(id, name) {
            return this._folderCall("PATCH", `/api/session-groups/${encodeURIComponent(id)}`, { name });
        },
        moveFolder(id, parent) {
            return this._folderCall("PATCH", `/api/session-groups/${encodeURIComponent(id)}`, { parent: parent || null });
        },
        deleteFolder(id) {
            return this._folderCall("DELETE", `/api/session-groups/${encodeURIComponent(id)}`);
        },
        moveSessions(names, group) {
            return this._folderCall("PUT", "/api/session-groups/members", { sessions: names, group: group || null });
        },
        // Drag and drop: a session (with its threads) or a group onto a group, or onto the
        // list's own sections to take it out of every group.
        dragging: null,
        dragStart(event, kind, id) {
            this.dragging = { kind, id };
            if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", id);
            }
        },
        dragEnd() { this.dragging = null; this.dropTarget = null; this.dropAt = null; },
        dropTarget: null,
        canDrop(target) {
            const d = this.dragging;
            if (!d || d.kind === "thread") return false;
            if (d.kind === "session") return (this.members[d.id] || null) !== (target || null);
            // A group never goes inside itself or its own sub-groups.
            for (let g = target; g; g = (this.folders.find(x => x.id === g) || {}).parent) {
                if (g === d.id) return false;
            }
            return ((this.folders.find(x => x.id === d.id) || {}).parent || null) !== (target || null);
        },
        dragOver(event, target) {
            if (!this.canDrop(target)) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            this.dropTarget = target || "";
        },
        async drop(event, target) {
            const d = this.dragging;
            this.dragEnd();
            if (!d || !this.canDrop.call({ ...this, dragging: d }, target)) return;
            event.preventDefault();
            if (d.kind === "session") await this.moveSessions([d.id], target);
            else await this.moveFolder(d.id, target);
        },
        // Reordering: a session drops before or after another session, a thread among its own
        // session's threads, a group before or after another group (or into it, mid-row). The
        // session and thread order is saved; a session dropped beside a grouped one joins its group.
        dropAt: null,
        dropPlace(event, middle) {
            const el = event.currentTarget;
            const rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            const y = rect && rect.height ? (event.clientY - rect.top) / rect.height : 1;
            if (middle && y > 0.25 && y < 0.75) return "into";
            return y < 0.5 ? "before" : "after";
        },
        _threadParent(name) {
            return (this.list.find(s => s.name === name) || {}).thread_parent || "";
        },
        _folderWithin(id, ancestor) {
            for (let g = id; g; g = (this.folders.find(x => x.id === g) || {}).parent) if (g === ancestor) return true;
            return false;
        },
        canReorder(kind, id) {
            const d = this.dragging;
            if (!d || d.kind !== kind || d.id === id) return false;
            if (kind === "thread") return this._threadParent(d.id) === this._threadParent(id);
            if (kind === "group") return !this._folderWithin(id, d.id);
            return true;
        },
        rowDragOver(event, kind, id) {
            const d = this.dragging;
            if (kind === "group" && d && d.kind === "session") return this.dragOver(event, id);
            if (!this.canReorder(kind, id)) return;
            const place = this.dropPlace(event, kind === "group");
            if (place === "into" && !this.canDrop(id)) { this.dropAt = null; this.dropTarget = null; return; }
            event.preventDefault();
            event.stopPropagation();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            this.dropAt = place === "into" ? null : { id, place };
            this.dropTarget = place === "into" ? id : null;
        },
        async rowDrop(event, kind, id) {
            const d = this.dragging;
            if (kind === "group" && d && d.kind === "session") return this.drop(event, id);
            const ok = this.canReorder(kind, id);
            const place = ok ? this.dropPlace(event, kind === "group") : null;
            const into = place === "into" && this.canDrop(id);
            this.dragEnd();
            if (!ok || (place === "into" && !into)) return;
            event.preventDefault();
            event.stopPropagation();
            if (kind === "group") {
                if (into) return this.moveFolder(d.id, id);
                const parent = (this.folders.find(g => g.id === id) || {}).parent || null;
                const siblings = this.folderChildren(parent).filter(g => g.id !== d.id);
                const order = siblings.findIndex(g => g.id === id) + (place === "after" ? 1 : 0);
                return this._folderCall("PATCH", `/api/session-groups/${encodeURIComponent(d.id)}`, { parent, order });
            }
            const roots = this.tree.map(s => ({ name: s.name, threads: (s.threads || []).map(x => x.name) }));
            const move = names => {
                names.splice(names.indexOf(d.id), 1);
                names.splice(names.indexOf(id) + (place === "after" ? 1 : 0), 0, d.id);
            };
            if (kind === "thread") {
                const family = roots.find(s => s.name === this._threadParent(id));
                if (!family) return;
                move(family.threads);
            } else {
                const names = roots.map(s => s.name);
                move(names);
                roots.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
            }
            await this.saveOrder(roots.flatMap(s => [s.name, ...s.threads]));
            const group = this.members[id] || null;
            if (kind === "session" && (this.members[d.id] || null) !== group) await this.moveSessions([d.id], group);
        },
        saveOrder(names) {
            this.listOrder = names;
            return this._folderCall("PUT", "/api/session-groups/order", { sessions: names });
        },
        // The "…" menu for a session, thread or group: every action in one place.
        menu: { open: false, x: 0, y: 0, kind: "", name: "", id: "" },
        openMenu(event, kind, target) {
            _menuAnchor = event && event.currentTarget;
            const rect = _menuAnchor && _menuAnchor.getBoundingClientRect ? _menuAnchor.getBoundingClientRect() : null;
            const x = rect ? rect.right : (event && event.clientX) || 0;
            const y = rect ? rect.bottom + 4 : (event && event.clientY) || 0;
            this.menu = {
                open: true,
                x: Math.max(8, Math.min(x - 220, window.innerWidth - 240)),
                y: Math.max(8, Math.min(y, window.innerHeight - 320)),
                kind,
                name: kind === "group" ? "" : target.name,
                id: kind === "group" ? target.id : "",
            };
        },
        closeMenu(refocus = true) {
            this.menu = { ...this.menu, open: false };
            if (refocus && _menuAnchor && _menuAnchor.focus) _menuAnchor.focus();
            _menuAnchor = null;
        },
        menuItems() {
            const m = this.menu;
            if (!m.open) return [];
            if (m.kind === "group") {
                return [
                    { act: "new-sub", label: "New group inside", icon: "folder" },
                    { act: "rename", label: "Rename", icon: "pencil" },
                    ...(this.folders.find(g => g.id === m.id) || {}).parent
                        ? [{ act: "to-top", label: "Move to top level", icon: "arrow-up" }] : [],
                    { sep: true },
                    { act: "delete-group", label: "Delete group", icon: "trash-2", tone: "danger",
                      hint: "Its sessions stay" },
                ];
            }
            const s = (this.list || []).find(x => x.name === m.name) || { name: m.name };
            const thread = !!s.thread_parent;
            const current = s.name === (Alpine.store("chat").currentName || this.current);
            const items = [];
            if (!thread) items.push({ act: "new-thread", label: "New thread", icon: "git-branch" });
            if (this.isLoaded(s.name) && !current) items.push({ act: "unload", label: "Unload", icon: "log-out" });
            if (!thread) {
                const here = this.members[s.name] || null;
                items.push({ sep: true }, { heading: "Move to group" });
                const add = (parent, depth) => {
                    for (const g of this.folderChildren(parent)) {
                        items.push({ act: "move", group: g.id, label: g.name, icon: "folder", depth,
                                     checked: g.id === here });
                        add(g.id, depth + 1);
                    }
                };
                add(null, 0);
                items.push({ act: "new-group", label: "New group…", icon: "plus" });
                if (here) items.push({ act: "ungroup", label: "Remove from group", icon: "x" });
            }
            items.push({ sep: true });
            if (s.archived_at) items.push({ act: "restore", label: "Restore", icon: "rotate-ccw" });
            else items.push({ act: "archive", label: "Archive", icon: "archive", disabled: current,
                              hint: current ? "Open another session first" : "" });
            items.push({ act: "delete", label: "Delete", icon: "trash-2", tone: "danger", disabled: current,
                         hint: current ? "Open another session first" : "" });
            return items;
        },
        async runMenu(item, event) {
            const m = { ...this.menu };
            if (!item || item.disabled || !item.act) return;
            const anchor = _menuAnchor;
            this.closeMenu(item.act !== "delete" && item.act !== "delete-group");
            const s = (this.list || []).find(x => x.name === m.name) || { name: m.name, threads: [] };
            const family = this.tree.find(f => f.name === m.name);
            switch (item.act) {
                case "new-thread": return Alpine.store("threads").create(m.name);
                case "unload": return this.unload(m.name);
                case "archive": return this.setArchived(m.name, true);
                case "restore": return this.setArchived(m.name, false);
                case "move": return this.moveSessions([m.name], item.group);
                case "ungroup": return this.moveSessions([m.name], null);
                case "new-group":
                    return this.askName("New group", "", anchor, name => this.createFolder(name, null, [m.name]));
                case "new-sub":
                    this.foldersOpen = { ...this.foldersOpen, [m.id]: true };
                    return this.askName("New group", "", anchor, name => this.createFolder(name, m.id));
                case "rename": {
                    const g = this.folders.find(x => x.id === m.id);
                    return this.askName("Rename group", g ? g.name : "", anchor, name => this.renameFolder(m.id, name));
                }
                case "to-top": return this.moveFolder(m.id, null);
                case "delete-group": {
                    const g = this.folders.find(x => x.id === m.id);
                    return Alpine.store("confirm").ask(`Delete group '${g ? g.name : ""}'? Its sessions stay.`, event,
                        () => this.deleteFolder(m.id), { danger: true });
                }
                case "delete": {
                    const label = s.thread_parent ? `thread '${s.thread_title || s.name}'` : `session '${s.name}'`;
                    const tail = family && family.threads.length ? " Its threads stay." : "";
                    return Alpine.store("confirm").ask(`Delete ${label}?${tail}`, event,
                        () => this.remove(m.name), { danger: true });
                }
            }
        },
        // A small name field next to the menu's button: Enter saves, Escape cancels.
        naming: { open: false, title: "", value: "", x: 0, y: 0 },
        askName(title, value, anchor, onSave) {
            _menuNamed = onSave;
            _menuAnchor = anchor;
            const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
            this.naming = {
                open: true, title, value,
                x: Math.max(8, Math.min((rect ? rect.right : 0) - 260, window.innerWidth - 280)),
                y: Math.max(8, Math.min((rect ? rect.bottom : 0) + 4, window.innerHeight - 140)),
            };
        },
        async saveName() {
            const value = String(this.naming.value || "").trim();
            const done = _menuNamed;
            if (!value || !done) return;
            this.naming = { ...this.naming, open: false };
            _menuNamed = null;
            await done(value);
            if (_menuAnchor && _menuAnchor.focus) _menuAnchor.focus();
        },
        cancelName() {
            this.naming = { ...this.naming, open: false };
            _menuNamed = null;
            if (_menuAnchor && _menuAnchor.focus) _menuAnchor.focus();
        },
        // Arrow keys walk the menu's enabled items; Home/End jump.
        menuFocus(root, step) {
            const items = Array.from(root.querySelectorAll(".w-menu__item:not(:disabled)"));
            if (!items.length) return;
            const at = items.indexOf(root.ownerDocument.activeElement);
            const next = step === "first" ? 0 : step === "last" ? items.length - 1
                : (at + step + items.length) % items.length;
            items[next].focus();
        },
        // Each group collapses; open by default, the person's choice is remembered, and a
        // filter opens both so every match shows.
        groupsOpen: (() => {
            try { return JSON.parse(localStorage.getItem("mucli-sessions-groups") || "{}") || {}; }
            catch (e) { return {}; }
        })(),
        isGroupOpen(key, q = "") {
            if (String(q || "").trim()) return true;
            const chosen = (this.groupsOpen || {})[key];
            // Archive starts closed: it is a record, not working space.
            if (chosen === undefined) return key !== "archived";
            return chosen !== false;
        },
        toggleGroup(key, q = "") {
            this.groupsOpen = { ...this.groupsOpen, [key]: !this.isGroupOpen(key, q) };
            try { localStorage.setItem("mucli-sessions-groups", JSON.stringify(this.groupsOpen)); }
            catch (e) { /* private mode */ }
        },
        // Thread families collapse so a long list stays short. Collapsed by
        // default, except the family holding the open thread; the person's
        // own choice wins and is remembered; a filter opens every match.
        expanded: (() => {
            try { return JSON.parse(localStorage.getItem("mucli-sessions-expanded") || "{}") || {}; }
            catch (e) { return {}; }
        })(),
        isExpanded(family, q = "") {
            if (String(q || "").trim()) return true;
            const chosen = (this.expanded || {})[family.name];
            if (chosen !== undefined) return chosen;
            const current = Alpine.store("chat").currentName || this.current;
            return (family.threads || []).some(t => t.name === current);
        },
        setExpanded(name, open) {
            this.expanded = { ...this.expanded, [name]: !!open };
            try { localStorage.setItem("mucli-sessions-expanded", JSON.stringify(this.expanded)); }
            catch (e) { /* private mode */ }
        },
        toggleFamily(family, q = "") {
            this.setExpanded(family.name, !this.isExpanded(family, q));
        },
        // Outcomes seen live in this tab win over the (older) server snapshot.
        _liveOutcomes() {
            return Object.fromEntries(Object.entries(this.outcomes || {}).filter(([, o]) => o && o.live));
        },
        recordOutcome(name, status, error = "") {
            const previous = (this.outcomes || {})[name];
            // An error event and its turn_complete arrive together: the error stands.
            if (status === "completed" && previous && previous.status === "error" && previous.live
                && Date.now() / 1000 - previous.at < 2) return;
            this.outcomes = { ...this.outcomes, [name]: { status, error: String(error || ""), at: Date.now() / 1000, live: true } };
            if (name !== Alpine.store("chat").currentName) this.unseen = { ...this.unseen, [name]: true };
        },
        markSeen(name) {
            if (this.unseen && this.unseen[name]) {
                const next = { ...this.unseen };
                delete next[name];
                this.unseen = next;
            }
        },
        /* One state per session for the sidebar (Wash status vocabulary):
         * running → needs you → error → paused → done (finished while you were away) → loaded.
         * Null for a session that is not loaded. */
        state(name) {
            const vocab = (window.WASH && window.WASH.vocabulary && window.WASH.vocabulary.status) || {};
            const make = (key, status, label, hint) => ({ key, label, hint, glyph: (vocab[status] || {}).glyph || "●",
                tone: (vocab[status] || {}).semantic || "neutral" });
            if (this.isBusy(name)) return make("running", "active", "running", "A turn is running");
            if ((Alpine.store("prompts").queue || []).some(p => p.session_name === name))
                return make("waiting", "waiting", "needs you", "Waiting for your answer");
            if (!this.isLoaded(name)) return null;
            const outcome = (this.outcomes || {})[name];
            if (outcome && outcome.status === "error")
                return make("error", "failed", "error", outcome.error ? `Last turn failed: ${outcome.error}` : "Last turn failed");
            if (outcome && outcome.status === "interrupted")
                return { ...make("paused", "unverified", "paused", "Paused; /continue resumes"), glyph: "‖" };
            if (this.unseen && this.unseen[name]) return make("done", "done", "done", "Finished while you were away");
            return { key: "loaded", label: "loaded", hint: "Loaded in the background", glyph: "", tone: "ok" };
        },
        isBusy(name) {
            // Server-reported busy OR locally-tracked busy. The local
            // slot flag flips on /send before the server has echoed an
            // event back, so the sidebar dot lights up immediately.
            return (this.busy || []).includes(name) ||
                   Alpine.store("chat").isBusy(name);
        },
        async switchTo(name) {
            const target = (this.list || []).find(s => s.name === name);
            if (target && target.thread_parent && (this.expanded || {})[target.thread_parent] === false) {
                this.setExpanded(target.thread_parent, true);
            }
            // In-memory? Just refocus locally and ask the server to flip
            // its focus pointer. No page reload, so the previously-active
            // session keeps streaming its turn into its own slot.
            const chat = Alpine.store("chat");
            const previous = this.current;
            const settle = () => {
                if (this._switchingTo === name) this._switchingTo = null;
                this._switchedAt = performance.now();
            };
            const back = () => {
                settle();
                if (this.current !== name) return;
                this.current = previous;
                if (chat.currentName === name && previous) chat.focus(previous);
            };
            const follow = () => {
                // mode.load() refreshes the active mode's panel store
                // via panelModes — no explicit teacher/feature call needed.
                const mode = Alpine.store("mode").load();
                Alpine.store("workPlan").load();
                // Session-scoped safety state: approvals + plan mode.
                Alpine.store("yolo").load();
                Alpine.store("planMode").load();
                // Model selector and thread roster of the new session.
                return Promise.all([
                    mode,
                    Alpine.store("inspector").loadCurrentProvider(),
                    Alpine.store("threads").load(name),
                ]);
            };
            if (this.isLoaded(name)) {
                // Already in memory: show it now. The transcript this browser
                // has rendered before appears at once and is refreshed
                // underneath; the server's focus pointer follows. The
                // previously-active session keeps streaming into its own slot.
                this._switchingTo = name;
                this.current = name;
                this.markSeen(name);
                chat.focus(name);
                chat.loadHistory(name);
                try {
                    const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/focus`, {
                        method: "POST",
                    });
                    if (!r.ok) {
                        const d = await r.json().catch(() => ({}));
                        const problem = describeSessionLoadError(d, `Could not switch sessions (${r.status})`);
                        Alpine.store("toast").show(`${problem.title}
${problem.text}`, "error", 14000);
                        back();
                        return;
                    }
                } catch (e) {
                    Alpine.store("toast").show(`Could not switch sessions: ${e}`, "error");
                    back();
                    return;
                }
                settle();
                if (this.current !== name) return;      // the person moved on meanwhile
                await follow();
                return;
            }
            // Not loaded yet — POST /load (which is idempotent).
            const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/load`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({}),
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                const problem = describeSessionLoadError(d, `Load failed (${r.status})`);
                Alpine.store("toast").show(`${problem.title}
${problem.text}`, "error", 16000);
                return;
            }
            this._switchingTo = name;
            this.current = name;
            if (!this.loaded.includes(name)) this.loaded = [...this.loaded, name];
            this.markSeen(name);
            chat.focus(name);
            try {
                // The transcript, the session list and the session's settings
                // load side by side.
                await Promise.all([chat.loadHistory(name), this.load(), follow()]);
            } finally {
                settle();
            }
        },
        // Archive keeps a session (and the threads beneath it) on disk but moves it to the
        // Archive group; restore brings it back.
        async setArchived(name, archived) {
            const verb = archived ? "archive" : "unarchive";
            const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/${verb}`, { method: "POST" });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(d.detail || `${archived ? "Archive" : "Restore"} failed (${r.status})`, "error");
                return false;
            }
            Alpine.store("toast").show(archived ? `'${name}' archived` : `'${name}' restored`, "success");
            await this.load();
            return true;
        },
        async remove(name) {
            const r = await fetch(`/api/sessions/${encodeURIComponent(name)}`, { method: "DELETE" });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(d.detail || `Delete failed (${r.status})`, "error");
                return;
            }
            Alpine.store("toast").show(`Session '${name}' deleted`, "success");
            await this.load();
        },
        async unload(name) {
            const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/unload`, {
                method: "POST",
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(
                    d.detail || `Unload failed (${r.status})`, "error", 6000,
                );
                return false;
            }
            await this.load();
            return true;
        },
        async deactivate() {
            // Detach is intentionally non-blocking: a failed or wedged
            // provider turn must never trap the user in this GUI view.
            const r = await fetch("/api/sessions/active/detach", { method: "POST" });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(d.detail || `Leave failed (${r.status})`, "error");
                return false;
            }
            location.reload();
            return true;
        },
    });

    Alpine.store("threads", {
        groupId: null,
        currentThreadId: null,
        roster: [],
        activity: [],
        loading: false,
        error: "",
        lastEventId: 0,
        get currentName() {
            return Alpine.store("chat").currentName || Alpine.store("sessions").current;
        },
        statusClass(status) {
            return ["running", "waiting_peer", "awaiting_approval"].includes(status)
                ? "busy" : "";
        },
        get groupRoster() {
            // Threads sidebar section = current session's thread-group roster
            // ONLY. The /api/threads roster is the whole group (current thread
            // included); singleton groups mean "no threads yet", so the
            // session stays in the Sessions section instead of masquerading
            // as a thread.
            return this.roster || [];
        },
        async load(name = null) {
            const target = name || this.currentName;
            if (!target) return;
            this.loading = true;
            this.error = "";
            try {
                const params = new URLSearchParams({ session_name: target });
                const r = await fetch("/api/threads?" + params.toString(), { cache: "no-store" });
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || `thread load failed (${r.status})`);
                // Only a different group needs its activity from the start;
                // a poll of the same group asks for what is new.
                const fresh = d.thread_group_id !== this.groupId || !this.lastEventId;
                this.groupId = d.thread_group_id;
                this.currentThreadId = d.current_thread_id;
                this.roster = d.threads || [];
                await this.loadActivity(fresh);
            } catch (e) {
                this.error = String(e || "thread load failed");
            } finally {
                this.loading = false;
            }
        },
        async loadActivity(reset = false) {
            const target = this.currentName;
            if (!target) return;
            const params = new URLSearchParams({
                session_name: target,
                after_id: reset ? "0" : String(this.lastEventId || 0),
                limit: "300",
            });
            try {
                const r = await fetch("/api/threads/activity?" + params.toString(), { cache: "no-store" });
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || `activity load failed (${r.status})`);
                const events = d.events || [];
                this.activity = reset ? events : this.activity.concat(events).slice(-500);
                this.lastEventId = Number(d.last_event_id || this.lastEventId || 0);
            } catch (e) {
                this.error = String(e || "activity load failed");
            }
        },
        // Unread peer messages for a thread of the current group (0 otherwise).
        unread(sessionName) {
            const row = (this.roster || []).find(t => t.session_name === sessionName);
            return (row && row.unread_count) || 0;
        },
        async create(parentName = null) {
            const title = window.prompt("New thread title", "New thread");
            if (title == null || !title.trim()) return;
            try {
                const r = await fetch("/api/threads", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        parent_session_name: parentName || this.currentName,
                        title: title.trim(),
                        activate: true,
                    }),
                });
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || `thread create failed (${r.status})`);
                await Alpine.store("sessions").load();
                await Alpine.store("sessions").switchTo(d.session_name);
                await this.load(d.session_name);
                Alpine.store("toast").show(`Thread '${title.trim()}' created`, "success");
            } catch (e) {
                Alpine.store("toast").show(String(e || "thread create failed"), "error", 9000);
            }
        },
        async switchTo(thread) {
            if (!thread || !thread.session_name) return;
            await Alpine.store("sessions").switchTo(thread.session_name);
            await this.load(thread.session_name);
        },
        async remove(thread) {
            if (!thread || !thread.thread_id) return;
            const sessions = Alpine.store("sessions");
            if (thread.session_name && thread.session_name === this.currentName) {
                Alpine.store("toast").show("Switch to another thread before deleting this one.", "error", 6000);
                return;
            }
            // The server refuses to delete a thread whose session is loaded in memory:
            // unload it first (an idle, non-current thread loses nothing by unloading).
            if (thread.session_name && sessions.isLoaded(thread.session_name)) {
                if (sessions.isBusy(thread.session_name)) {
                    Alpine.store("toast").show(`Thread '${thread.title || thread.session_name}' is running — wait for its turn to finish.`, "error", 6000);
                    return;
                }
                if (!(await sessions.unload(thread.session_name))) return;
            }
            try {
                const params = new URLSearchParams({
                    session_name: this.currentName || "",
                });
                const r = await fetch(
                    `/api/threads/${encodeURIComponent(thread.thread_id)}?${params.toString()}`,
                    { method: "DELETE", cache: "no-store" },
                );
                const d = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(d.detail || `thread delete failed (${r.status})`);
                Alpine.store("toast").show(
                    `Thread '${thread.title || thread.session_name}' deleted`,
                    "success",
                );
                await Alpine.store("sessions").load();
                await this.load(this.currentName);
            } catch (e) {
                Alpine.store("toast").show((e && e.message) || String(e || "Thread delete failed"), "error", 9000);
            }
        },
    });

    // ── Toast notifications ──────────────────────────────────
    // Toasts render through window.WashToast (static/js/wash_shell.js) into
    // the shared live regions (partials/toast_region.html): info/success go
    // to the polite region and auto-dismiss after 5s, errors go to the
    // assertive region and persist until dismissed (G§9.16, §11). The
    // `messages` list only backs the legacy Alpine template when WashToast is
    // unavailable.
    Alpine.store("toast", {
        messages: [],
        _nextId: 0,
        _tone(type) {
            return { success: "ok", ok: "ok", error: "danger", danger: "danger", warn: "attention", warning: "attention", attention: "attention" }[type] || "info";
        },
        // Fallback rendering (templates/partials/toast_region.html) uses the
        // same Wash toast component as WashToast: tone + status glyph.
        tone(type) { return this._tone(type); },
        glyph(type) { return { ok: "✓", danger: "✗", attention: "◆" }[this._tone(type)] || "●"; },
        show(msg, type = "info", ms = 5000, options = {}) {
            const tone = this._tone(type);
            if (window.WashToast && typeof window.WashToast.show === "function") {
                const timeout = tone === "danger" ? 0 : (ms > 0 ? Math.max(ms, 5000) : 0);
                return window.WashToast.show(msg, tone, { timeout, action: options.action });
            }
            const id = this._nextId++;
            this.messages.push({ id, msg, type });
            if (ms > 0 && tone !== "danger") setTimeout(() => this.dismiss(id), ms);
            return null;
        },
        dismiss(id) {
            this.messages = this.messages.filter(m => m.id !== id);
        },
    });

    Alpine.store("artifacts", {
        bySession: {},
        loading: false,
        loadedName: null,
        get current() {
            const name = Alpine.store("chat").currentName;
            return (name && this.bySession[name]) || [];
        },
        visualizations() {
            return this.current.filter(a => a.kind === "visualization");
        },
        files() {
            return this.current.filter(a => a.kind !== "visualization");
        },
        async load(name, force = false) {
            const target = name || Alpine.store("chat").currentName;
            if (!target) return;
            if (!force && this.loadedName === target && this.bySession[target]) return;
            this.loading = true;
            try {
                const r = await fetch(`/api/sessions/${encodeURIComponent(target)}/artifacts?_ts=${Date.now()}`, { cache: "no-store" });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    throw new Error(d.detail || `artifact load failed (${r.status})`);
                }
                const d = await r.json();
                this.bySession[target] = d.artifacts || [];
                this.loadedName = target;
            } catch (error) {
                Alpine.store("toast").show(String(error), "error");
            } finally {
                this.loading = false;
            }
        },
        add(artifact, name) {
            if (!artifact || !artifact.artifact_id) return;
            const target = name || Alpine.store("chat").currentName;
            if (!target) return;
            const items = this.bySession[target] || [];
            this.bySession[target] = [artifact, ...items.filter(a => a.artifact_id !== artifact.artifact_id)];
            this.loadedName = target;
        },
        async remove(artifactId, name) {
            const target = name || Alpine.store("chat").currentName;
            if (!target) return;
            const r = await fetch(
                `/api/sessions/${encodeURIComponent(target)}/artifacts/${encodeURIComponent(artifactId)}`,
                { method: "DELETE" },
            ).catch(() => null);
            if (!r || !r.ok) {
                const d = r ? await r.json().catch(() => ({})) : {};
                // Already gone on the server: drop it here too; anything else is reported.
                if (!r || r.status !== 404) {
                    Alpine.store("toast").show(d.detail || `Couldn't delete the artifact (${r ? r.status : "offline"})`, "error");
                    return;
                }
            }
            this.bySession[target] = (this.bySession[target] || []).filter(
                a => a.artifact_id !== artifactId
            );
        },
        formatSize(bytes) {
            const n = Number(bytes) || 0;
            if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
            if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
            return `${n} B`;
        },
    });

    // ── Slash command completion ───────────────────────────────
    //
    // Multi-level: command → subcommand → dynamic args (sessions,
    // features, files, etc.). Mirrors the TUI's SlashCommandCompleter
    // tree from mu/ui/input.py.

    // ── Shell panel (container mode) ───────────────────────────────────
    //
    // WebSocket-backed interactive shell into the session's attached
    // container. Opens via the tools menu → Shell entry (only visible
    // for container sessions). Uses the same /api/containers/{name}/shell
    // WS endpoint as the containers page modal.

    Alpine.store("shell", {
        // MUCLI_SHELL_QOL_V1
        output: "",
        input: "",
        containerName: null,
        connected: false,
        connecting: false,
        error: null,
        followOutput: true,
        history: [],
        historyIndex: 0,
        historyDraft: "",
        _socket: null,
        _loaded: false,
        _intentional_close: false,
        _completionSeq: 0,

        async load() {
            if (this._loaded) return;
            this._loaded = true;
            if (this._socket) this.disconnect();
            this.output = "";
            this.error = null;
            this.containerName = null;
            this.followOutput = true;

            try {
                const r = await fetch("/api/sessions/active");
                const d = await r.json();
                const container = d.container;
                if (!container || !container.name) {
                    this.error = "No container attached to this session.";
                    return;
                }
                this.containerName = container.name;
                this._loadHistory();
                this.connect();
            } catch (e) {
                this.error = `Failed to resolve container: ${e}`;
            }
        },

        connect() {
            if (!this.containerName) return;
            this._intentional_close = false;
            this.connecting = true;
            this.connected = false;
            this.followOutput = true;
            const proto = location.protocol === "https:" ? "wss:" : "ws:";
            const url = `${proto}//${location.host}/api/containers/${encodeURIComponent(this.containerName)}/shell`;
            const socket = new WebSocket(url);
            this._socket = socket;

            socket.onopen = () => {
                this.connecting = false;
                this.connected = true;
                this.error = null;
                this._appendOutput(`Connected to ${this.containerName}\n`, true);
            };
            socket.onmessage = (event) => {
                const raw = String(event.data);
                if (raw.startsWith("{")) {
                    try {
                        const message = JSON.parse(raw);
                        if (message.type === "shell_completion") {
                            this._applyCompletion(message);
                            return;
                        }
                    } catch (_) {
                        // A command may legitimately print JSON.
                    }
                }
                this._appendOutput(raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""));
            };
            socket.onclose = () => {
                this.connecting = false;
                this.connected = false;
                if (this._socket === socket) {
                    if (!this._intentional_close) {
                        this._appendOutput("\n[shell disconnected]\n");
                    }
                    this._socket = null;
                }
            };
            socket.onerror = () => {
                this.connecting = false;
                this.connected = false;
                this.error = "Shell connection failed. Is the container running?";
            };
        },

        send(command) {
            const cmd = command !== undefined ? command : this.input;
            if (this._socket && this._socket.readyState === WebSocket.OPEN) {
                this._recordHistory(cmd);
                this.followOutput = true;
                this._appendOutput(`$ ${cmd}\n`, true);
                this._socket.send(cmd + "\n");
                this.input = "";
            }
        },

        complete() {
            if (!this._socket || this._socket.readyState !== WebSocket.OPEN) return;
            const line = this.input;
            this._socket.send(JSON.stringify({
                type: "shell_complete",
                request_id: String(++this._completionSeq),
                line,
                cursor: line.length,
            }));
        },

        historyMove(direction) {
            if (!this.history.length) return;
            if (this.historyIndex === this.history.length) this.historyDraft = this.input;
            this.historyIndex = Math.max(
                0,
                Math.min(this.history.length, this.historyIndex + direction),
            );
            this.input = this.historyIndex === this.history.length
                ? this.historyDraft
                : this.history[this.historyIndex];
        },

        disconnect() {
            this._intentional_close = true;
            if (this._socket) {
                this._socket.close();
                this._socket = null;
            }
            this.connected = false;
            this.connecting = false;
            this._loaded = false;
        },

        clear() {
            this.output = "";
            this.followOutput = true;
        },

        onScroll(event) {
            const el = event && event.currentTarget;
            if (!el) return;
            this.followOutput = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
        },

        jumpToEnd() {
            this.followOutput = true;
            this._scroll(true);
        },

        _historyKey() {
            return `mucli-shell-history:${this.containerName || "default"}`;
        },

        _loadHistory() {
            try {
                const value = JSON.parse(localStorage.getItem(this._historyKey()) || "[]");
                this.history = Array.isArray(value) ? value.map(String).slice(-200) : [];
            } catch (_) {
                this.history = [];
            }
            this.historyIndex = this.history.length;
            this.historyDraft = "";
        },

        _recordHistory(command) {
            const value = String(command || "").trim();
            if (!value) return;
            this.history = this.history.filter((item) => item !== value);
            this.history.push(value);
            this.history = this.history.slice(-200);
            this.historyIndex = this.history.length;
            this.historyDraft = "";
            try {
                localStorage.setItem(this._historyKey(), JSON.stringify(this.history));
            } catch (_) {}
        },

        _applyCompletion(message) {
            if (String(message.source || "") !== this.input) return;
            const start = Math.max(0, Math.min(Number(message.start) || 0, this.input.length));
            const end = Math.max(start, Math.min(Number(message.end) || this.input.length, this.input.length));
            const replacement = String(message.replacement || "");
            const candidates = Array.isArray(message.candidates) ? message.candidates : [];
            if (replacement) {
                this.input = this.input.slice(0, start) + replacement + this.input.slice(end);
                return;
            }
            if (candidates.length > 1) {
                this._appendOutput(`\n${candidates.join("  ")}\n`);
            }
        },

        _appendOutput(text, force = false) {
            if (!text) return;
            this.output += text;
            this._scroll(force);
        },

        _scroll(force = false) {
            if (!force && !this.followOutput) return;
            this.$nextTick(() => {
                const el = document.getElementById("shell-output");
                if (el) el.scrollTop = el.scrollHeight;
            });
        },
    });

    Alpine.store("cmdComplete", {
        commands: [],
        visible: false,
        items: [],
        selectedIdx: 0,
        _dynCache: {},
        _subTree: {
            "/history":       { subs: ["clear", "show"] },
            "/session":       { subs: ["list", "load", "new", "delete"],
                                nested: { new: { subs: ["--type"], nested: { "--type": { subs: ["chat", "workspace", "container"] } } } },
                                dynamic: { load: "sessions", delete: "sessions" } },
            "/workspace":     { subs: ["folder", "file", "clear"],
                                nested: {
                                    folder: { subs: ["remove", "clear"],
                                              dynamic: { remove: "path_dir", "": "path_dir" } },
                                    file:   { subs: ["clear"],
                                              dynamic: { "": "path_file" } },
                                } },
            "/model":         { dynamic: { "": "models" } },
            "/provider":      { subs: ["anthropic", "gemini", "ollama", "openai", "local"] },
            "/ollama":        { subs: ["status", "models", "options", "pull"] },
            "/set":           { subs: ["layer"], dynamic: { "": "variables", layer: "layer_ids" } },
            "/get":           { dynamic: { "": "variables", layer: "layer_ids" },
                                subs: ["layer"] },
            "/unset":         { dynamic: { "": "variables" }, subs: ["--all"] },
            "/mode":          { dynamic: { "": "modes" } },
            "/plan":          { subs: ["on", "off", "toggle"] },
            "/verbose":       { subs: ["on", "off", "toggle"] },
            "/show-thinking": { subs: ["on", "off", "toggle"] },
            "/goal":          { subs: ["set", "clear", "show", "help"] },
            "/research":      { subs: ["status", "questions", "claims", "gaps", "sources", "show",
                                       "bibliography", "biblio", "bib", "stats", "topic", "topics",
                                       "export", "clear", "new"] },
            "/memory":        { subs: ["status", "list", "clear"],
                                nested: {
                                    list:  { dynamic: { "": "memory_targets" } },
                                    clear: { subs: ["task", "scratchpad", "all"] },
                                } },
            "/tool":          { subs: ["list", "enable", "disable"],
                                dynamic: { enable: "tools", disable: "tools" } },
            "/feature":       { subs: ["list", "show", "new", "load", "delete",
                                       "status", "phases", "exit", "unload"],
                                dynamic: { load: "features", delete: "features",
                                           status: "features", phases: "features" } },
            "/teach":         { subs: ["list", "new", "load", "delete", "exit",
                                       "unload", "status", "next", "grades",
                                       "curriculum", "help"] },
            "/t":             { subs: ["list", "new", "load", "delete", "exit",
                                       "unload", "status", "next", "grades",
                                       "curriculum", "help"] },
            "/stats":         { subs: ["clear"] },
            "/skills":        { dynamic: { "": "skills" } },
            "/docs":          { dynamic: { "": "docs" } },
        },

        async load() {
            try {
                const r = await fetch("/api/chat/commands");
                const data = await r.json();
                this.commands = (data.commands || []).map(c => ({
                    name: c.names[0],
                    aliases: c.names.slice(1),
                    help: c.help,
                }));
            } catch (e) { console.error("cmdComplete.load", e); }
        },

        async _fetchDynamic(kind) {
            if (kind.startsWith("path_")) return null;
            if (this._dynCache[kind]) return this._dynCache[kind];
            try {
                const r = await fetch(`/api/chat/completions?kind=${encodeURIComponent(kind)}`);
                const data = await r.json();
                this._dynCache[kind] = data.items || [];
                return this._dynCache[kind];
            } catch (e) { return []; }
        },

        async _fetchPath(prefix, dirsOnly) {
            const parts = prefix.split("/");
            const dir = parts.length > 1 ? parts.slice(0, -1).join("/") || "/" : ".";
            const partial = parts[parts.length - 1] || "";
            try {
                const r = await fetch(`/api/browse?path=${encodeURIComponent(dir)}`);
                if (!r.ok) return [];
                const data = await r.json();
                return (data.entries || [])
                    .filter(e => dirsOnly ? e.is_dir : true)
                    .filter(e => !partial || e.name.toLowerCase().startsWith(partial.toLowerCase()))
                    .map(e => ({ label: e.name + (e.is_dir ? "/" : ""), value: e.path + (e.is_dir ? "/" : ""), isPath: true }));
            } catch (e) { return []; }
        },

        async _addDynItems(items, kind, query, prefix, level) {
            if (kind.startsWith("path_")) {
                const pathItems = await this._fetchPath(query, kind === "path_dir");
                for (const p of pathItems) {
                    items.push({ label: p.label, desc: "", value: prefix + p.value, level, isPath: true });
                }
            } else {
                const dynItems = await this._fetchDynamic(kind);
                if (dynItems) {
                    for (const d of dynItems) {
                        if (d.toLowerCase().startsWith(query)) {
                            items.push({ label: d, desc: "", value: prefix + d, level });
                        }
                    }
                }
            }
        },

        async update(text) {
            if (!text.startsWith("/")) { this.close(); return; }

            const parts = text.split(/\s+/);
            const cmd = parts[0];

            // Level 0: completing the command name itself (no space typed yet)
            if (parts.length === 1) {
                const q = cmd.toLowerCase();
                this.items = this.commands
                    .filter(c => c.name.toLowerCase().startsWith(q) ||
                                 c.aliases.some(a => a.toLowerCase().startsWith(q)))
                    .map(c => ({ label: c.name, desc: c.help, value: c.name, level: 0 }));
                this.selectedIdx = 0;
                this.visible = this.items.length > 0;
                return;
            }

            const tree = this._subTree[cmd];
            if (!tree) { this.close(); return; }

            // Level 1: completing the subcommand or first arg
            if (parts.length === 2) {
                const q = parts[1].toLowerCase();
                const items = [];

                if (tree.subs) {
                    for (const s of tree.subs) {
                        if (s.toLowerCase().startsWith(q)) {
                            items.push({ label: s, desc: "", value: cmd + " " + s, level: 1 });
                        }
                    }
                }

                if (tree.dynamic && tree.dynamic[""] !== undefined) {
                    await this._addDynItems(items, tree.dynamic[""], q, cmd + " ", 1);
                }

                this.items = items;
                this.selectedIdx = 0;
                this.visible = items.length > 0;
                return;
            }

            const sub = parts[1].toLowerCase();

            // Level 2+: nested subcommand trees (e.g. /workspace folder → remove/clear)
            if (parts.length >= 3 && tree.nested) {
                const nested = tree.nested[sub];
                if (nested) {
                    if (parts.length === 3) {
                        const q = parts[2].toLowerCase();
                        const items = [];
                        if (nested.subs) {
                            for (const s of nested.subs) {
                                if (s.toLowerCase().startsWith(q)) {
                                    items.push({ label: s, desc: "", value: cmd + " " + parts[1] + " " + s, level: 2 });
                                }
                            }
                        }
                        const nDynKey = nested.dynamic && (nested.dynamic[parts[2]] !== undefined ? parts[2] : nested.dynamic[""] !== undefined ? "" : null);
                        if (nDynKey !== null && nested.dynamic) {
                            const kind = nested.dynamic[nDynKey];
                            await this._addDynItems(items, kind, q, cmd + " " + parts[1] + " ", 2);
                        }
                        this.items = items;
                        this.selectedIdx = 0;
                        this.visible = items.length > 0;
                        return;
                    }
                    if (parts.length === 4 && nested.dynamic) {
                        const subSub = parts[2].toLowerCase();
                        const kind = nested.dynamic[subSub];
                        if (kind) {
                            const items = [];
                            await this._addDynItems(items, kind, parts[3].toLowerCase(), cmd + " " + parts[1] + " " + parts[2] + " ", 3);
                            this.items = items;
                            this.selectedIdx = 0;
                            this.visible = items.length > 0;
                            return;
                        }
                    }
                }
            }

            // Dynamic arg after a subcommand (e.g. /session load <name>,
            // /tool enable <name>, /feature load <id>)
            if (parts.length === 3 && tree.dynamic) {
                const kind = tree.dynamic[sub];
                if (kind) {
                    const items = [];
                    await this._addDynItems(items, kind, parts[2].toLowerCase(), cmd + " " + parts[1] + " ", 2);
                    this.items = items;
                    this.selectedIdx = 0;
                    this.visible = items.length > 0;
                    return;
                }
            }

            // No matches at this depth
            this.close();
        },

        close() {
            this.visible = false;
            this.items = [];
            this.selectedIdx = 0;
        },
        moveUp() {
            const len = this.items.length;
            if (len) this.selectedIdx = (this.selectedIdx - 1 + len) % len;
        },
        moveDown() {
            const len = this.items.length;
            if (len) this.selectedIdx = (this.selectedIdx + 1) % len;
        },
        accept(textarea) {
            if (!this.items.length) return;
            const item = this.items[this.selectedIdx];
            const hasMore = item.level === 0 && this._subTree[item.value];
            const isDir = item.isPath && item.value.endsWith("/");
            textarea.value = item.value + (item.isPath ? "" : " ");
            textarea.dispatchEvent(new Event("input"));
            if (hasMore || isDir) {
                this.update(textarea.value);
            } else {
                this.close();
            }
        },
        invalidateCache(kind) {
            if (kind) delete this._dynCache[kind];
            else this._dynCache = {};
        },
    });

    Alpine.store("mode", {
        // `active` is the VIEW — which panel the UI shows.
        // `realMode` is the actual MuCLI backend mode.
        // They can diverge: top picker changes view only,
        // chat composer mode selector changes real mode.
        active: "default",
        realMode: "default",
        modes: [],
        views: [],
        sessionType: "workspace",
        hasExecutionWorkspace: false,
        panelModes: ["teacher", "feature", "research", "security", "loop", "debug", "threads", "history", "systemPrompts", "memory", "workspace", "artifacts", "shell"],
        async load() {
            const r = await fetch("/api/modes");
            const data = await r.json();
            this.modes = data.modes || [];
            this.views = data.views || [];
            this.sessionType = data.session_type || "workspace";
            this.hasExecutionWorkspace = !!data.has_execution_workspace;
            this.realMode = data.current || "default";
            this.active = this.realMode;
            // Mu revision 2: the workspace panel is the chat page's aside pane. On a
            // wide view it shows by default — the last view you chose, else Files
            // (an attached workspace or a container) or Context — unless you closed it.
            if (!this.panelModes.includes(this.active)) {
                const fallback = this.defaultView();
                if (fallback) this.active = fallback;
            }
            const store = this.panelModes.includes(this.active)
                ? Alpine.store(this.active)
                : null;
            if (store && typeof store.load === "function") store.load();
            // The composer foot shows the real mode's one-word state (Mu §6.1).
            const real = this.realMode !== this.active && this.panelModes.includes(this.realMode)
                ? Alpine.store(this.realMode) : null;
            if (real && typeof real.load === "function") real.load();
        },
        // " · reproduced" / " · t3 of 9" / " · paused" for the composer foot.
        footWord() {
            const store = this.panelModes.includes(this.realMode) ? Alpine.store(this.realMode) : null;
            const word = store && typeof store.footWord === "function" && store.loaded ? store.footWord() : "";
            return word ? ` · ${word}` : "";
        },
        defaultView() {
            const layout = Alpine.store("layout");
            if (!layout || !layout.panelOpen) return null;
            if (!window.matchMedia || !window.matchMedia("(width >= 1200px)").matches) return null;
            let saved = null;
            try { saved = localStorage.getItem("mucli-panel-view"); } catch (e) { /* private mode */ }
            if (saved && this.panelModes.includes(saved)) return saved;
            return this.hasExecutionWorkspace ? "workspace" : "memory";
        },
        async set(name) {
            const r = await fetch(`/api/modes/${name}`, { method: "POST" });
            if (r.ok) {
                this.realMode = name;
                this.active = name;
            } else {
                const d = await r.json().catch(() => ({}));
                Alpine.store("chat").addInfo(d.detail || `mode switch failed (${r.status})`);
            }
            await this.load();
        },
        setView(name) {
            this.active = name;
            if (this.panelModes.includes(name)) {
                try { localStorage.setItem("mucli-panel-view", name); } catch (e) { /* private mode */ }
            }
            const store = this.panelModes.includes(name)
                ? Alpine.store(name)
                : null;
            if (store && typeof store.load === "function") store.load();
        },
    });

    // Shared chrome for the mode operating surfaces.  The native mode stores
    // still own their data and actions; this store only keeps exploration
    // state (lens, query, evidence-guide disclosure) stable across refreshes.
    Alpine.store("modeWorkspace", {
        selected: {},
        queries: {},
        qualityOpen: {},
        _storageKey: "mucli.mode-workspace.v1",
        init() {
            try {
                const saved = JSON.parse(localStorage.getItem(this._storageKey) || "{}");
                this.selected = saved.selected || {};
                this.queries = saved.queries || {};
                this.qualityOpen = saved.qualityOpen || {};
            } catch (_) { /* private browsing / corrupt state */ }
        },
        _persist() {
            try {
                localStorage.setItem(this._storageKey, JSON.stringify({
                    selected: this.selected,
                    queries: this.queries,
                    qualityOpen: this.qualityOpen,
                }));
            } catch (_) { /* exploration state is best-effort */ }
        },
        modeName() {
            return (Alpine.store("mode") || {}).active || "default";
        },
        current() {
            const store = Alpine.store(this.modeName());
            return (store && store.workspace) || null;
        },
        selectedView(modeName) {
            const mode = modeName || this.modeName();
            const workspace = this.current();
            const available = (workspace && workspace.views || []).map(v => v.id);
            const saved = this.selected[mode];
            return available.includes(saved) ? saved : "overview";
        },
        select(viewId) {
            const mode = this.modeName();
            this.selected[mode] = viewId || "overview";
            this._persist();
        },
        shows(...viewIds) {
            const selected = this.selectedView();
            return selected === "overview" || viewIds.includes(selected);
        },
        query(modeName) {
            return this.queries[modeName || this.modeName()] || "";
        },
        setQuery(value) {
            this.queries[this.modeName()] = value || "";
            this._persist();
        },
        matches(...values) {
            const q = this.query().trim().toLowerCase();
            if (!q) return true;
            return values.flat(Infinity).some(value =>
                String(value == null ? "" : value).toLowerCase().includes(q)
            );
        },
        toggleQuality() {
            const mode = this.modeName();
            this.qualityOpen[mode] = !this.qualityOpen[mode];
            this._persist();
        },
        isQualityOpen() {
            return !!this.qualityOpen[this.modeName()];
        },
    });

    Alpine.store("prompts", {
        queue: [],
        // `active` returns the head prompt FOR THE FOCUSED SESSION.
        // Background-session prompts queue up but don't render inline
        // until the user switches to that session. A getter (not a
        // method) so Alpine's proxy tracks dependencies.
        get active() {
            const cur = Alpine.store("chat").currentName;
            for (const item of this.queue) {
                const name = item && item.session_name;
                if (!name || !cur || name === cur) return item;
            }
            return null;
        },
        // List of prompts for the currently-focused session (cards render
        // inline; queue beyond the head shows as "N more pending" badge).
        get visibleQueue() {
            const cur = Alpine.store("chat").currentName;
            return this.queue.filter(item => {
                const name = item && item.session_name;
                return !name || !cur || name === cur;
            });
        },
        // Approval queue (G§9.9): one card shows at a time with "1 of N" and
        // previous/next controls; `cursor` indexes visibleQueue.
        cursor: 0,
        get cursorIndex() {
            const n = this.visibleQueue.length;
            return n ? Math.min(Math.max(0, this.cursor), n - 1) : 0;
        },
        step(delta) {
            const n = this.visibleQueue.length;
            if (!n) return;
            this.cursor = (this.cursorIndex + delta + n) % n;
            queueMicrotask(() => this.focusCard());
        },
        // Move focus to the current card's heading. Only called from user
        // actions (the top-bar attention chip, previous/next), so it arms the
        // card's keyboard shortcuts. Never focuses Approve.
        focusCard() {
            requestAnimationFrame(() => {
                const card = document.querySelector(".w-approval[data-current]");
                if (!card) return;
                card.scrollIntoView({ block: "nearest", behavior: "smooth" });
                const heading = card.querySelector("[data-approval-heading]");
                if (heading) {
                    card.dataset.armed = "true";
                    heading.focus({ preventScroll: true });
                }
            });
        },
        // Assertive live-region text for the newest prompt (G§9.9, §11).
        announcement: "",
        announce(text) {
            this.announcement = "";
            requestAnimationFrame(() => { this.announcement = String(text || ""); });
        },
        push(payload) {
            if (!this.queue.some(x => x.id === payload.id)) this.queue.push(payload);
        },
        // Questions wait indefinitely on the server, so a reload or a dropped connection must
        // bring them back: rebuild the queue from /api/prompts (new ones added, ended ones dropped).
        async resync() {
            try {
                const r = await fetch("/api/prompts", { cache: "no-store" });
                if (!r.ok) return;
                const pending = (await r.json()).pending || [];
                const ids = new Set(pending.map(p => p.id));
                this.queue = this.queue.filter(x => ids.has(x.id));
                for (const p of pending) {
                    const { id, ...prompt } = p;
                    this.push({ id, prompt, session_name: prompt.session_name || null });
                }
            } catch (_) { /* next reconnect retries */ }
        },
        // Remove a specific id from the queue (used after answer/cancel
        // since the head isn't always the right one with cross-session
        // prompts in flight).
        _remove(id) {
            const i = this.queue.findIndex(x => x.id === id);
            if (i >= 0) this.queue.splice(i, 1);
        },
        async answer(id, value) {
            if (!id) return false;
            try {
                const r = await fetch(`/api/prompts/${id}/answer`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(value),
                });
                if (!r.ok) {
                    Alpine.store("chat").addError(
                        `prompt answer failed (${r.status})`
                    );
                    return false;
                }
                this._remove(id);
                return true;
            } catch (e) {
                Alpine.store("chat").addError(`prompt answer failed: ${e}`);
                return false;
            }
        },
        async cancel(id) {
            if (id) {
                try {
                    const r = await fetch(`/api/prompts/${id}/cancel`, { method: "POST" });
                    if (!r.ok) {
                        Alpine.store("chat").addError(`prompt cancel failed (${r.status})`);
                        return false;
                    }
                    this._remove(id);
                    return true;
                } catch (e) {
                    Alpine.store("chat").addError(`prompt cancel failed: ${e}`);
                    return false;
                }
            } else {
                // Edge case (no id): drop the head item to unstick the UI.
                this.queue.shift();
                return true;
            }
        },
    });

    Alpine.store("tokens", { input: 0, output: 0, total: 0, total_cost: 0, api_seconds: 0, wall_seconds: 0 });

    // Live context fill for the top-bar meter (G§9.14). Display only: fed by
    // every focused-session `context_snapshot` (the pre_provider_call hook)
    // and primed once per session load. Never feeds back into budgets.
    Alpine.store("context", {
        fillPct: 0,
        totalTokens: 0,
        contextLimit: 0,
        layers: [],
        at: 0,
        get known() { return this.at > 0 && this.contextLimit > 0; },
        get level() {
            const pct = Number(this.fillPct) || 0;
            return pct >= 85 ? "danger" : (pct >= 65 ? "caution" : "");
        },
        get label() {
            if (!this.known) return "Context not measured yet";
            return `Context ${Math.round(Number(this.fillPct) || 0)}% · ${_fmtTok(this.totalTokens)} of ${_fmtTok(this.contextLimit)} tokens`;
        },
        apply(snap) {
            if (!snap) return;
            this.fillPct = Number(snap.fill_pct) || 0;
            this.totalTokens = Number(snap.total_tokens) || 0;
            this.contextLimit = Number(snap.context_limit) || 0;
            this.layers = Array.isArray(snap.layers) ? snap.layers.map(layer => ({
                id: layer.id, label: layer.label || layer.name || layer.id,
                tokens: Number(layer.tokens) || 0,
            })) : [];
            this.at = Date.now();
        },
        reset() { this.fillPct = 0; this.totalTokens = 0; this.contextLimit = 0; this.layers = []; this.at = 0; },
        async prime(name) {
            try {
                const target = name || Alpine.store("chat").currentName;
                const suffix = target ? `&session_name=${encodeURIComponent(target)}` : "";
                const r = await fetch(`/api/memory/state?cols=4&rows=4${suffix}`);
                if (!r.ok) return;
                this.apply(await r.json());
            } catch (e) { /* the meter stays empty until the first snapshot */ }
            await this.primeTotals(name);
        },
        // Session totals (tokens, cost, API and wall time) for the context panel;
        // turn_complete keeps them current afterwards.
        async primeTotals(name) {
            try {
                const target = name || Alpine.store("chat").currentName;
                const query = target ? `?session_name=${encodeURIComponent(target)}` : "";
                const r = await fetch(`/api/sessions/active${query}`);
                if (!r.ok) return;
                const d = await r.json();
                if (d && d.tokens) Object.assign(Alpine.store("tokens"), d.tokens);
            } catch (e) { /* totals stay at their last value */ }
        },
    });

    // Model effort for agent turns (`reasoning_effort`; "" = provider default). Each
    // provider maps the neutral levels: Anthropic effort, OpenAI reasoning_effort,
    // Ollama think. Lower = faster, less thinking.
    Alpine.store("effort", {
        value: "",
        levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        label(level) {
            return level ? ({ xhigh: "XHigh" }[level] || level.charAt(0).toUpperCase() + level.slice(1)) : "Default";
        },
        async load() {
            try {
                const r = await fetch("/api/providers/current");
                const d = await r.json();
                this.value = d.effort || "";
                if (Array.isArray(d.effort_levels) && d.effort_levels.length) this.levels = d.effort_levels;
            } catch (e) { console.error("effort.load", e); }
        },
        async set(level) {
            const previous = this.value;
            this.value = level || "";
            try {
                const r = level
                    ? await fetch("/api/variables/reasoning_effort", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ value: level }),
                    })
                    : await fetch("/api/variables/reasoning_effort", { method: "DELETE" });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    throw new Error(d.detail || `effort update failed (${r.status})`);
                }
                Alpine.store("toast").show(`Effort → ${this.label(level)}`, "success");
            } catch (e) {
                this.value = previous;
                Alpine.store("toast").show(String(e.message || e), "error");
            }
        },
    });

    // Plan mode (session.variables.plan_mode): read-only enforcement. The
    // header pill + composer strip render only while it is on. State comes
    // from GET /api/variables; `/plan` and POST /api/variables/plan_mode both
    // publish a `plan_mode_changed` SSE event so the indicator stays live.
    Alpine.store("planMode", {
        active: false,
        busy: false,
        tooltip: "Plan mode: read-only. File edits, shell writes and other write tools are blocked.",
        async load() {
            try {
                const r = await fetch("/api/variables");
                const d = await r.json();
                for (const g of (d.groups || [])) {
                    for (const v of (g.variables || [])) {
                        if (v.key === "plan_mode") { this.active = v.value === true || v.value === "true"; return; }
                    }
                }
                this.active = false;
            } catch (e) { console.error("planMode.load", e); }
        },
        apply(value) { this.active = !!value; },
        async set(next) {
            if (this.busy) return false;
            this.busy = true;
            try {
                const r = await fetch("/api/variables/plan_mode", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ value: !!next }),
                });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || `Could not change plan mode (${r.status})`, "error");
                    return false;
                }
                this.active = !!next;
                Alpine.store("toast").show(
                    next ? "Plan mode ON — writing is blocked" : "Plan mode OFF — write tools unblocked",
                    next ? "info" : "success",
                );
                return true;
            } catch (e) {
                console.error("planMode.set", e);
                return false;
            } finally {
                this.busy = false;
            }
        },
        async turnOff({ confirmFirst = false } = {}) {
            if (!this.active) return;
            if (confirmFirst && !window.confirm("Turn off plan mode? The agent will be able to edit files and run write tools again.")) return;
            await this.set(false);
        },
    });

    // Sandbox health (mu/sandbox/health.py) for the session header: a chat or workspace
    // session names what its sandbox has turned off, e.g. "network off: pasta not installed".
    Alpine.store("sandbox", {
        snapshot: null,
        async load() {
            try {
                const r = await fetch("/api/sandbox/health");
                if (r.ok) this.snapshot = await r.json();
            } catch (e) { console.error("sandbox.load", e); }
        },
        degraded(sessionType) {
            if (!["chat", "workspace"].includes(sessionType || "workspace")) return "";
            const caps = (this.snapshot && this.snapshot.capabilities) || {};
            const needed = sessionType === "chat" ? ["file_tools", "bash", "network"] : ["bash", "network"];
            const off = needed.filter(k => caps[k] && !caps[k].available);
            if (!off.length) return "";
            const first = caps[off[0]];
            return `Sandboxed · ${off.map(k => k.replace("_", " ")).join(", ")} off: ${first.reason || "see Settings → Sandbox"}`;
        },

        // Access grants (mu/sandbox/grants.py). Agents only ask (request_access); every
        // decision here is the operator's. Scope = session name.
        grants: [],
        async loadGrants() {
            try {
                const r = await fetch("/api/sandbox/grants");
                if (r.ok) this.grants = (await r.json()).grants || [];
            } catch (e) { console.error("sandbox.loadGrants", e); }
        },
        grantsFor(scope, status) {
            return this.grants.filter(g => g.scope === scope && g.status === status);
        },
        upsertGrant(grant) {
            const rest = this.grants.filter(g => g.id !== grant.id);
            this.grants = ["pending", "active"].includes(grant.status) ? [...rest, grant] : rest;
        },
        describe(g) {
            const what = g.kind === "ssh" ? "SSH agent, config read-only" : g.kind === "docker" ? "Docker engine" : g.kind === "port" ? `port ${g.target}` : g.target;
            return `${what} · ${g.kind === "path" ? (g.mode === "rw" ? "read-write" : "read-only") : g.kind}`;
        },
        remaining(g) {
            const s = Math.max(0, Math.round((g.expires_at ? g.expires_at * 1000 - Date.now() : (g.seconds || 0) * 1000) / 1000));
            return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`;
        },
        async decide(id, action, body) {
            try {
                const token = (await (await fetch("/api/csrf", { credentials: "same-origin" })).json()).token;
                const r = await fetch(`/api/sandbox/grants/${encodeURIComponent(id)}/${action}`, {
                    method: "POST", credentials: "same-origin",
                    headers: { "x-mucli-csrf": token, "content-type": "application/json" },
                    body: JSON.stringify(body || {}),
                });
                const data = await r.json();
                if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
                this.upsertGrant(data);
                window.WashSheet?.close();
                return data;
            } catch (e) { window.WashToast?.show(e.message, "danger"); return null; }
        },
        // Per-session Access panel (GET/PUT /api/sessions/{name}/access): what this session
        // can reach, its pending/active grants, the operator's settings for it, and the
        // sandbox health in one line with Check again. Opened from the header lock button
        // and from the "Sandboxed" state line.
        access: null,
        accessSession: "",
        async loadAccess(name) {
            try {
                const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/access`, { credentials: "same-origin" });
                if (r.ok) { this.access = await r.json(); this.accessSession = name; }
            } catch (e) { console.error("sandbox.loadAccess", e); }
            return this.access;
        },
        accessLabel(sessionType) {
            if (!["chat", "workspace"].includes(sessionType || "workspace")) return "";
            const a = this.access && this.access.session === Alpine.store("chat").currentName ? this.access : null;
            if (a && a.settings.unconfined && (sessionType || "workspace") === "workspace") return "Unconfined";
            return this.degraded(sessionType) ? "Limited" : "Sandboxed";
        },
        async saveAccess(name, patch) {
            try {
                const token = (await (await fetch("/api/csrf", { credentials: "same-origin" })).json()).token;
                const r = await fetch(`/api/sessions/${encodeURIComponent(name)}/access`, {
                    method: "PUT", credentials: "same-origin",
                    headers: { "x-mucli-csrf": token, "content-type": "application/json" },
                    body: JSON.stringify(patch),
                });
                const data = await r.json();
                if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
                this.access = data; this.accessSession = name;
                window.WashToast?.show("Access saved", "ok");
                return data;
            } catch (e) { window.WashToast?.show(e.message, "danger"); return null; }
        },
        async checkAgain() {
            try {
                const token = (await (await fetch("/api/csrf", { credentials: "same-origin" })).json()).token;
                const r = await fetch("/api/sandbox/health/run", {
                    method: "POST", credentials: "same-origin", headers: { "x-mucli-csrf": token },
                });
                if (r.ok) this.snapshot = await r.json();
            } catch (e) { window.WashToast?.show(e.message, "danger"); }
        },
        async openAccess(event) {
            if (!window.WashSheet) return;
            const name = Alpine.store("chat").currentName;
            const type = Alpine.store("mode").sessionType || "workspace";
            const a = await this.loadAccess(name);
            if (!a) { window.WashToast?.show("Could not load this session's access", "danger"); return; }
            // GPUs and accelerators on this machine (any vendor), offered by PCI address.
            let devices = [];
            try {
                const r = await fetch("/api/sandbox/optins/choices", { credentials: "same-origin" });
                if (r.ok) devices = (await r.json()).devices || [];
            } catch { /* no device list: the panel still works without it */ }
            const body = document.createElement("div");
            body.className = "w-access";
            const render = view => {
                const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
                const caps = view.health.capabilities || {};
                const s = view.settings;
                const on = k => caps[k] && caps[k].available;
                const sw = (name, checked, title, sub, extra = "") => `<label class="w-switch w-access__switch"><span class="w-switch__label"><span class="w-row__title">${esc(title)}</span>${sub ? `<span class="w-row__sub">${esc(sub)}</span>` : ""}</span><input class="w-switch__input" type="checkbox" role="switch" name="${name}"${checked ? " checked" : ""}${extra}></label>`;
                const unavailable = k => (on(k) ? "" : ` · ${(caps[k] && caps[k].reason) || "not available on this computer"}`);
                const unconfined = type === "workspace" && s.unconfined;
                const folderRows = (view.folders || []).map(f => {
                    const mode = (s.folders || {})[f] || "rw";
                    const opt = (v, label) => `<option value="${v}"${mode === v ? " selected" : ""}>${label}</option>`;
                    return `<label class="w-row w-access__folder"><span class="w-row__main"><span class="w-row__title">${esc(f.split("/").pop() || f)}</span><span class="w-row__sub">${esc(f)}</span></span><select class="w-input" data-size="sm" name="folder" data-path="${esc(f)}" aria-label="Access to ${esc(f)}">${opt("rw", "Read-write")}${opt("ro", "Read-only")}${opt("off", "Off")}</select></label>`;
                });
                if (type === "chat") folderRows.push(`<li class="w-row"><span class="w-row__main"><span class="w-row__title">Scratch folder</span><span class="w-row__sub">Read-write · deleted with the session</span></span></li>`);
                const pending = view.grants.filter(g => g.status === "pending");
                const active = view.grants.filter(g => g.status === "active");
                const grantRows = [
                    ...pending.map(g => `<li class="w-row" data-status="pending"><span class="w-row__main"><span class="w-row__title">Requested: ${esc(this.describe(g))}</span><span class="w-row__sub">${esc(g.reason)}</span></span><button type="button" class="w-btn" data-size="sm" data-variant="secondary" data-review="${esc(g.id)}">Review</button></li>`),
                    ...active.map(g => `<li class="w-row" data-status="active"><span class="w-row__main"><span class="w-row__title">${esc(this.describe(g))}</span><span class="w-row__sub">${esc(this.remaining(g))} left</span></span><button type="button" class="w-btn" data-size="sm" data-variant="ghost" data-revoke="${esc(g.id)}">Revoke</button></li>`),
                ];
                const problems = (view.health.problems || []).map(p => `<li class="w-row"><span class="w-row__main"><span class="w-row__title">${esc(p.title)}${p.affects.length ? ` · turns off ${esc(p.affects.join(", "))}` : ""}</span><span class="w-row__sub">${esc(p.fix || p.detail)}</span>${p.command ? `<code class="w-access__cmd">${esc(p.command)}</code>` : ""}</span></li>`);
                const group = (title, inner) => `<section class="w-access__block" aria-label="${esc(title)}"><h3 class="w-access__title">${esc(title)}</h3>${inner}</section>`;
                body.innerHTML = `
                    <section class="w-access__block" aria-label="Health">
                        <p class="w-access__headline" data-status="${esc(view.health.status)}">${esc(view.health.headline)}</p>
                        ${problems.length ? `<ul class="w-rows">${problems.join("")}</ul><div class="w-btn-row"><button type="button" class="w-btn" data-variant="secondary" data-check-again>Check again</button></div>` : ""}
                    </section>
                    ${grantRows.length ? group("Access grants", `<ul class="w-rows">${grantRows.join("")}</ul>`) : ""}
                    <form data-access-form>
                    ${unconfined ? `<p class="w-access__headline" data-status="warning">Shell runs unconfined: commands see your whole computer. File tools still stay in the folders below.</p>` : ""}
                    ${folderRows.length ? group("Folders", `<div class="w-rows">${folderRows.join("")}</div>`) : ""}
                    ${view.toolchains.length ? group("Toolchains", sw("toolchains", s.toolchains, "Toolchains", "Read-only · " + view.toolchains.join(", "))) : ""}
                    ${group("Capabilities",
                        sw("bash", s.bash, "Shell", "Sandboxed bash" + unavailable("bash"))
                        + sw("network", s.network, "Internet", "Internet only; your computer and local network stay blocked" + unavailable("network"))
                        + sw("ssh", s.ssh, "SSH", "Only through an access grant you approve" + unavailable("ssh"))
                        + sw("docker", s.docker, "Docker", "Only through an access grant you approve; full control of the host's containers" + unavailable("docker"))
                        + sw("window", s.window, "Window sharing", "The agent can ask to see and record one window you pick. Pictures go to the model provider, secrets included")
                        + sw("limits", s.limits, "Resource limits", "CPU time and file size capped. Off for long builds or training."))}
                    ${devices.length ? group("GPUs and accelerators", devices.map(d => sw("pci", (s.pci_devices || []).includes(d.address), d.name, d.address + (d.driver ? ` · ${d.driver}` : "") + (d.usable ? "" : " · not usable on this computer"), ` value="${esc(d.address)}"${d.usable ? "" : " disabled"}`)).join("")) : ""}
                    <details class="w-access__more"><summary class="w-access__title">More</summary>
                        <label class="w-field"><span class="w-field__label">Environment variables (names)</span><input class="w-input" name="env" value="${esc(s.env.join(", "))}" placeholder="KUBECONFIG"></label>
                        <label class="w-field"><span class="w-field__label">Extra read-only folders (one per line)</span><textarea class="w-input" name="ro_paths" rows="2">${esc(s.ro_paths.join("\n"))}</textarea></label>
                        <label class="w-field"><span class="w-field__label">Default grant length (minutes)</span><input class="w-input" type="number" min="1" max="480" name="grant_minutes" value="${esc(s.grant_minutes)}"></label>
                        ${type === "workspace" ? sw("unconfined", s.unconfined, "Unconfined shell", "No sandbox at all. Only for working on Mu itself.") : ""}
                    </details>
                    </form>`;
                const again = body.querySelector("[data-check-again]");
                if (again) again.onclick = async () => { await this.checkAgain(); render(await this.loadAccess(name)); };
                body.querySelectorAll("[data-revoke]").forEach(b => b.onclick = async () => { await this.decide(b.dataset.revoke, "revoke"); render(await this.loadAccess(name)); });
                body.querySelectorAll("[data-review]").forEach(b => b.onclick = ev => this.review(view.grants.find(g => g.id === b.dataset.review), ev));
                const form = body.querySelector("[data-access-form]");
                const more = form.querySelector("details");
                if (this._accessMoreOpen) more.open = true;
                more.ontoggle = () => { this._accessMoreOpen = more.open; };
                // Every control saves on change: no Save button.
                form.onchange = async ev => {
                    const el = ev.target;
                    const split = (v, re) => String(v || "").split(re).map(x => x.trim()).filter(Boolean);
                    let patch;
                    if (el.name === "folder") patch = { folders: { ...(s.folders || {}), [el.dataset.path]: el.value } };
                    else if (el.name === "pci") patch = { pci_devices: Array.from(form.querySelectorAll("input[name=pci]:checked"), i => i.value) };
                    else if (el.name === "env") patch = { env: split(el.value, /[\s,]+/) };
                    else if (el.name === "ro_paths") patch = { ro_paths: split(el.value, /\n+/) };
                    else if (el.name === "grant_minutes") patch = { grant_minutes: Number(el.value) || 15 };
                    else if (el.name === "unconfined" && el.checked
                        && !window.confirm("Run this session's shell with no sandbox? Its commands will see your whole computer.")) { el.checked = false; return; }
                    else patch = { [el.name]: el.checked };
                    const saved = await this.saveAccess(name, patch);
                    render(saved || await this.loadAccess(name));
                };
            };
            render(a);
            window.WashSheet.open({
                title: "Access",
                state: `${name} · ${type} session`,
                body,
                from: event && event.currentTarget,
                focus: true,
            });
        },
        review(grant, event) {
            if (!window.WashSheet) return;
            const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
            const body = document.createElement("div");
            const minutes = Math.round((grant.seconds || 900) / 60);
            body.innerHTML = `
                <p>${esc(grant.reason)}</p>
                <form class="w-form" data-grant-form>
                    ${grant.kind === "path" ? `
                    <label class="w-field"><span class="w-field__label">Folder (a subfolder narrows it)</span><input class="w-input" name="target" value="${esc(grant.target)}"></label>
                    <label class="w-field"><span class="w-field__label">Access</span><select class="w-input" name="mode">
                        <option value="ro"${grant.mode === "ro" ? " selected" : ""}>Read-only</option>
                        ${grant.mode === "rw" ? '<option value="rw" selected>Read-write</option>' : ""}
                    </select></label>` : ""}
                    <label class="w-field"><span class="w-field__label">Minutes (up to ${minutes})</span><input class="w-input" type="number" name="minutes" min="1" max="${minutes}" value="${minutes}"></label>
                    <div class="w-btn-row">
                        <button type="submit" class="w-btn" data-variant="primary">${grant.kind === "window" ? "Allow and choose window" : "Allow"}</button>
                        <button type="button" class="w-btn" data-variant="secondary" data-grant-deny>Deny</button>
                    </div>
                </form>`;
            const form = body.querySelector("[data-grant-form]");
            form.addEventListener("submit", ev => {
                ev.preventDefault();
                const f = new FormData(form);
                this.decide(grant.id, "approve", {
                    duration_minutes: Number(f.get("minutes")) || undefined,
                    mode: f.get("mode") || undefined,
                    target: f.get("target") || undefined,
                }).then(decided => {
                    if (decided?.kind === "window") Alpine.store("windowShare")?.choose(decided);
                });
            });
            body.querySelector("[data-grant-deny]").addEventListener("click", () => this.decide(grant.id, "deny"));
            window.WashSheet.open({
                title: `Access request · ${grant.kind}`,
                state: esc(this.describe(grant)),
                body,
                from: event && event.currentTarget,
                focus: true,
            });
        },
    });
    window.addEventListener("mu:sandbox-health", ev => { Alpine.store("sandbox").snapshot = ev.detail; });
    window.addEventListener("mu:sandbox-grant", ev => {
        const { event, grant } = ev.detail || {};
        if (!grant) return;
        const store = Alpine.store("sandbox");
        store.upsertGrant(grant);
        if (event === "request") window.WashToast?.show(`Access requested: ${store.describe(grant)}`, "attention");
    });

    Alpine.store("yolo", {
        active: false,
        async load() {
            try {
                const r = await fetch("/api/variables");
                const d = await r.json();
                for (const g of (d.groups || [])) {
                    for (const v of (g.variables || [])) {
                        if (v.key === "yolo") { this.active = !!v.value; return; }
                    }
                }
            } catch (e) { console.error("yolo.load", e); }
        },
        async toggle() {
            const next = !this.active;
            try {
                const r = await fetch("/api/variables/yolo", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ value: next }),
                });
                if (r.ok) {
                    this.active = next;
                    Alpine.store("toast").show(
                        next ? "YOLO ON — auto-approving tools" : "YOLO OFF — tools require approval",
                        next ? "info" : "success",
                    );
                    if (next) this._autoApprovePending();
                }
            } catch (e) { console.error("yolo.toggle", e); }
        },
        _autoApprovePending() {
            const prompts = Alpine.store("prompts");
            const chat = Alpine.store("chat");
            const currentName = chat.currentName;
            if (!currentName) return;
            const pending = prompts.queue.filter(item => {
                if (!item.prompt || item.prompt.shape !== "tool_approval") return false;
                if (item.prompt.approval_policy === "always_human" || item.prompt.requires_desktop) return false;
                return item.session_name === currentName;
            });
            for (const item of pending) {
                chat.addPromptResolved({
                    shape: "tool_approval",
                    title: "approve tool call",
                    answer: `auto-approved \`${item.prompt.tool_name || "tool"}\` (yolo)`,
                    toolName: item.prompt.tool_name || "",
                    target: window.WashToolCard ? window.WashToolCard.primaryArg(item.prompt.tool_args) : "",
                    auto: true,
                    cancelled: false,
                }, item.session_name);
                prompts.answer(item.id, { approved: true, remember: false });
            }
        },
    });

    // ── Skills management ─────────────────────────────────────
    Alpine.store("skills", {
        list: [],
        loaded: false,
        modalOpen: false,
        view: "list",
        editing: null,
        form: { name: "", description: "", trigger: "", body: "", scope: "global" },

        async load() {
            // The Work page (/work) shares base.html but has no chat session:
            // GET /api/skills would only answer 412 there, so skip it.
            if (document.getElementById("work-app")) return;
            try {
                const r = await fetch("/api/skills");
                if (!r.ok) return;
                const data = await r.json();
                this.list = data.skills || [];
                this.loaded = true;
            } catch (e) { console.error("skills.load", e); }
        },
        enabledCount() {
            return this.list.filter(s => s.enabled).length;
        },
        openModal() {
            this.view = "list";
            this.editing = null;
            this.modalOpen = true;
            this.load();
        },
        closeModal() {
            this.modalOpen = false;
            this.view = "list";
            this.editing = null;
        },
        startCreate() {
            this.form = { name: "", description: "", trigger: "", body: "", scope: "global" };
            this.editing = null;
            this.view = "edit";
        },
        startEdit(skill) {
            this.form = {
                name: skill.name,
                description: skill.description || "",
                trigger: skill.trigger || "",
                body: skill.body || "",
                scope: skill.source.includes("/.mu/skills/") && !skill.source.includes(
                    (typeof process !== "undefined" ? process.env.HOME : "~") + "/.mu/skills/"
                ) ? "workspace" : "global",
            };
            this.editing = skill.name;
            this.view = "edit";
        },
        backToList() {
            this.view = "list";
            this.editing = null;
        },
        async toggle(name) {
            const skill = this.list.find(s => s.name === name);
            if (!skill) return;
            const action = skill.enabled ? "disable" : "enable";
            try {
                const r = await fetch(`/api/skills/${encodeURIComponent(name)}/${action}`, { method: "POST" });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || `${action} failed`, "error");
                    return;
                }
                const data = await r.json();
                this.list = data.skills || this.list;
            } catch (e) {
                console.error("skills.toggle", e);
            }
        },
        async save() {
            const f = this.form;
            if (!f.name.trim()) {
                Alpine.store("toast").show("Skill name is required", "error");
                return;
            }
            try {
                const r = await fetch("/api/skills/save", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(f),
                });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || "Save failed", "error");
                    return;
                }
                const data = await r.json();
                this.list = data.skills || this.list;
                Alpine.store("toast").show(
                    `Skill '${f.name}' saved (${f.scope})`, "success",
                );
                this.view = "list";
                this.editing = null;
            } catch (e) {
                console.error("skills.save", e);
                Alpine.store("toast").show("Save failed", "error");
            }
        },
        async deleteSkill(name) {
            try {
                const r = await fetch(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || "Delete failed", "error");
                    return;
                }
                const data = await r.json();
                this.list = data.skills || this.list;
                Alpine.store("toast").show(`Skill '${name}' deleted`, "info");
                if (this.editing === name) {
                    this.view = "list";
                    this.editing = null;
                }
            } catch (e) {
                console.error("skills.delete", e);
                Alpine.store("toast").show("Delete failed", "error");
            }
        },
        async reload() {
            try {
                const r = await fetch("/api/skills/reload", { method: "POST" });
                if (!r.ok) return;
                const data = await r.json();
                this.list = data.skills || [];
                Alpine.store("toast").show(`${this.list.length} skills reloaded`, "success");
            } catch (e) { console.error("skills.reload", e); }
        },
        isBuiltin(skill) {
            return skill.source && !skill.source.includes("/.mu/skills/");
        },
    });

    Alpine.store("theme", {
        // Wash themes. `current` is the resolved theme ("paper" | "dusk") the
        // pre-paint bootstrap wrote to html[data-theme]; `preference` is the
        // stored choice ("system" | "paper" | "dusk"). route_theme.js
        // (window.MuTheme) owns persistence and the mucli-theme-change event.
        current: muWashTheme(),
        preference: window.MuTheme ? window.MuTheme.preference() : "system",
        get legacy() { return this.current === "dusk" ? "dark" : "light"; },
        toggle() {
            if (window.MuTheme) window.MuTheme.toggle();
            else toggleTheme();
        },
        set(preference) {
            if (window.MuTheme) window.MuTheme.set(preference);
        },
        _sync(detail) {
            this.current = detail.wash;
            this.preference = detail.preference;
            applyTheme(detail.wash);
            // Re-highlight existing code blocks after the theme switch.
            queueMicrotask(rehighlightAll);
        },
    });
    if (window.MuTheme) window.MuTheme.onChange((detail) => Alpine.store("theme")._sync(detail));

    Alpine.store("layout", {
        sidebarOpen: true,
        panelOpen: true,
        // Side nav width (184px). 220 was the previous default and is
        // treated as "never resized" so saved layouts adopt the new width.
        sidebarWidth: 184,
        panelWidth: 360,
        _dragging: null,

        init() {
            try {
                const saved = JSON.parse(localStorage.getItem("mucli-layout") || "{}");
                if (saved.sidebarOpen === false) this.sidebarOpen = false;
                if (saved.panelOpen === false) this.panelOpen = false;
                if (saved.sidebarWidth > 0 && saved.sidebarWidth !== 220) this.sidebarWidth = saved.sidebarWidth;
                if (saved.panelWidth > 0) this.panelWidth = saved.panelWidth;
                if (saved.sessionsCollapsed === true) this.sessionsCollapsed = true;
            } catch (e) {}
            this._applySessionsCollapsed();
            // Opening the mobile app should reveal the conversation first.
            // Drawer visibility on a phone must not overwrite desktop prefs.
            if (window.matchMedia('(max-width: 760px)').matches) this.sidebarOpen = false;
            // The shell owns the desktop collapse (wash_shell.js, every page): follow it.
            document.addEventListener('mucli:sidebar', (e) => { this.sidebarOpen = !!(e.detail && e.detail.open); });
        },
        _persist() {
            try {
                localStorage.setItem("mucli-layout", JSON.stringify({
                    sidebarOpen: this.sidebarOpen,
                    panelOpen: this.panelOpen,
                    sidebarWidth: this.sidebarWidth,
                    panelWidth: this.panelWidth,
                    sessionsCollapsed: this.sessionsCollapsed,
                }));
            } catch (e) {}
        },
        toggleSidebar() {
            if (window.WashShell && !window.matchMedia('(max-width: 760px)').matches) {
                window.WashShell.toggleSidebar();   // fires mucli:sidebar, which updates sidebarOpen
                return;
            }
            this.sidebarOpen = !this.sidebarOpen;
            if (!window.matchMedia('(max-width: 760px)').matches) this._persist();
        },
        closeMobileSidebar() {
            if (window.matchMedia('(max-width: 760px)').matches) this.sidebarOpen = false;
            this.closeSessions();
        },
        // Inside the persistent shell the sessions column is the view's own list pane
        // (templates/_layout.html .mu-viewside). Below 840px it hides; the session
        // header's Sessions button opens it as an overlay.
        sessionsOpen: false,
        // Wide views: the sessions list pane collapses away (html[data-viewside="collapsed"])
        // and the choice is remembered. Narrow views keep the overlay below.
        sessionsCollapsed: false,
        _wideSessions() { return !window.matchMedia("(width < 840px)").matches; },
        _applySessionsCollapsed() {
            if (this.sessionsCollapsed) document.documentElement.setAttribute("data-viewside", "collapsed");
            else document.documentElement.removeAttribute("data-viewside");
        },
        setSessionsCollapsed(collapsed) {
            this.sessionsCollapsed = !!collapsed;
            this._applySessionsCollapsed();
            this._persist();
        },
        get sessionsShown() {
            return this._wideSessions() ? !this.sessionsCollapsed : this.sessionsOpen;
        },
        // The session header's Sessions button: collapse/expand on wide views, overlay on narrow.
        sessionsButton() {
            if (this._wideSessions()) this.setSessionsCollapsed(!this.sessionsCollapsed);
            else this.toggleSessions();
        },
        toggleSessions(force) {
            this.sessionsOpen = typeof force === "boolean" ? force : !this.sessionsOpen;
            const side = document.querySelector(".mu-viewside");
            if (side) side.toggleAttribute("data-open", this.sessionsOpen);
            if (this._sessionsAway) {
                document.removeEventListener("pointerdown", this._sessionsAway, true);
                this._sessionsAway = null;
            }
            if (this.sessionsOpen) {
                // A tap outside the overlay (and outside its toggle) closes it.
                this._sessionsAway = (e) => {
                    if (e.target.closest(".mu-viewside, .w-chathead__sessions")) return;
                    this.toggleSessions(false);
                };
                document.addEventListener("pointerdown", this._sessionsAway, true);
            }
        },
        closeSessions() {
            if (this.sessionsOpen) this.toggleSessions(false);
        },
        togglePanel() {
            this.setPanel(!this.panelOpen);
        },
        // Open or close the workspace panel (Files, Context, Artifacts…) and remember it, so a
        // closed panel stays closed across reloads.
        setPanel(open) {
            this.panelOpen = !!open;
            // Zen widens the workspace over the chat; closing the panel ends it.
            if (!this.panelOpen && Alpine.store("workspace")) Alpine.store("workspace").zen = false;
            this._persist();
        },
        startDrag(which, e) {
            e.preventDefault();
            this._dragging = which;
            const app = document.querySelector(".app");
            document.body.classList.add("resizing");
            const self = this;
            const onMove = (me) => {
                if (!app) return;
                if (which === "sidebar") {
                    const w = Math.max(140, Math.min(500, me.clientX));
                    app.style.setProperty("--sidebar-w", w + "px");
                    self._dragVal = w;
                } else if (which === "panel") {
                    const w = Math.max(240, Math.min(700, window.innerWidth - me.clientX));
                    app.style.setProperty("--panel-w", w + "px");
                    self._dragVal = w;
                }
            };
            const onUp = () => {
                document.body.classList.remove("resizing");
                document.removeEventListener("mousemove", onMove);
                document.removeEventListener("mouseup", onUp);
                if (which === "sidebar" && self._dragVal) self.sidebarWidth = self._dragVal;
                if (which === "panel" && self._dragVal) self.panelWidth = self._dragVal;
                self._dragging = null;
                self._dragVal = null;
                self._persist();
            };
            document.addEventListener("mousemove", onMove);
            document.addEventListener("mouseup", onUp);
        },
    });

    // Research ledger panel (fragments/research_panel.html): questions → claims → quoted
    // evidence → sources, from GET /api/research/state. Pure helpers live in
    // research_ledger.js (window.MuResearch).
    Alpine.store("research", {
        questions: [],
        claims: [],
        sources: [],
        candidates: [],
        sourceCount: 0,
        candidateCount: 0,
        bibliography: "",
        currentQuestion: null,
        coverage: null,
        active: false,
        loaded: false,
        workspace: null,
        // The question whose claims are listed (null = the current one, else all).
        selectedQuestion: null,
        // Sources tab filter: "" = read and cited, or one state.
        sourceState: "",
        openSections: {
            questions: true,
            claims: true,
            matrix: false,
            sources: true,
            bibliography: false,
        },
        typeFilter: [],
        expandedSourceId: null,
        // The shared shell (mode_shell.html): title, sentence, tabs, Now.
        title: "Research",
        tab: "Questions",
        blockers: [],
        _shellState() {
            return { questions: this.questions, claims: this.claims, coverage: this.coverage,
                     source_count: this.sourceCount, blockers: this.blockers };
        },
        tabs() { return window.MuModeModels.research.tabs; },
        setTab(tab) { this.tab = tab; },
        sentence() { return window.MuModes.sentence(window.MuModeModels.research.sentence(this._shellState())); },
        sentenceHtml() { return window.MuModes.sentenceHtml(window.MuModeModels.research.sentence(this._shellState())); },
        now() { return window.MuModeModels.research.now(this._shellState()); },
        primary() { return null; },
        footWord() { return window.MuModeModels.research.footWord(this._shellState()); },
        async act(row, action) {
            if (action.id !== "resolve") return;
            const answer = await Alpine.store("modeAsk").ask({ title: "Answer the blocker",
                body: window.MuModeModels.blockerQuestion(row.blocker),
                label: "Your answer — the agent picks it up straight away", confirm: "Answer" });
            if (answer === null) return;
            const r = await fetch(`/api/mode-state/blockers/${encodeURIComponent(row.ref)}/resolve`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ resolution: answer }) });
            if (r.ok) await this.load();
        },
        runPrimary() {},
        openSource(source, event) {
            if (!window.WashSheet || !source) return;
            const st = this.vstyle("research_source_state", source.state);
            window.WashSheet.open({
                title: source.title,
                state: window.MuModes.sentenceHtml([st.label, source.origin || ""]),
                body: window.MuModeModels.research.sourceSheet(source, this.claims),
                param: { key: "open", value: source.id ? `s${source.id}` : source.source_id },
                from: event && event.currentTarget,
            });
        },
        async openCitation(n, event) {
            if (!this.loaded) await this.load();
            const src = this.sources.find(s => String(s.id) === String(n));
            if (src) this.openSource(src, event);
        },
        async openReport() {
            const r = await fetch("/api/research/report");
            const d = r.ok ? await r.json() : { markdown: "" };
            Alpine.store("modeExpand").open("research", "report", { title: "Report", markdown: d.markdown || "" });
        },
        citationPreview(n) {
            for (const c of this.claims) {
                const ev = (c.evidence || []).find(e => String(e.citation_id) === String(n));
                if (ev) return ev.excerpt;
            }
            const src = this.sources.find(s => String(s.id) === String(n));
            return src ? src.title : "";
        },

        async load() {
            try {
                const r = await fetch("/api/research/state");
                const d = await r.json();
                this.active = !!d.active;
                this.questions = d.questions || [];
                this.claims = d.claims || [];
                this.sources = d.sources || [];
                this.candidates = d.candidates || [];
                this.sourceCount = d.source_count || 0;
                this.candidateCount = d.candidate_count || 0;
                this.bibliography = d.bibliography || "";
                this.currentQuestion = d.current_question || null;
                this.coverage = d.coverage || null;
                this.workspace = d.workspace || null;
                this.blockers = d.blockers || [];
                if (this.selectedQuestion && !this.questions.some(q => q.id === this.selectedQuestion)) {
                    this.selectedQuestion = null;
                }
                this.loaded = true;
            } catch (e) {
                console.error("research.load", e);
            }
        },
        isEmpty() {
            return !this.questions.length && !this.sourceCount && !this.candidateCount;
        },
        toggleSection(name) {
            this.openSections[name] = !this.openSections[name];
        },
        vstyle(table, key) {
            return window.MuResearch.vstyle(table, key);
        },
        questionRows() {
            const ws = Alpine.store("modeWorkspace");
            return window.MuResearch.tree(this.questions).filter(q => ws.matches(q.text, q.id, q.status));
        },
        focusQuestion() {
            return this.selectedQuestion || this.currentQuestion || null;
        },
        selectQuestion(id) {
            this.selectedQuestion = this.selectedQuestion === id ? null : id;
        },
        questionText(id) {
            const q = this.questions.find(item => item.id === id);
            return q ? q.text : "";
        },
        claimsHeading() {
            const id = this.focusQuestion();
            return id ? this.questionText(id) : "All claims";
        },
        visibleClaims() {
            const ws = Alpine.store("modeWorkspace");
            return window.MuResearch.claimsFor(this.claims, this.focusQuestion())
                .filter(c => ws.matches(c.text, c.question_id, c.confidence, c.kind));
        },
        claimSources(claim) {
            return (claim.evidence || []).map(e => `[^${e.citation_id}]` + (e.stance === "contradicts" ? "✗" : "")).join(" ");
        },
        sourcesById() {
            return Object.fromEntries(this.sources.map(s => [s.id, s]));
        },
        openClaim(claim, event) {
            if (!window.WashSheet) return;
            const conf = this.vstyle("research_confidence", claim.confidence);
            window.WashSheet.open({
                title: claim.text,
                state: `<span class="w-state__part">${window.MuResearch.esc(conf.label)}</span>` +
                    (claim.contested ? `<span class="w-state__part" data-tone="attention">contested</span>` : ""),
                body: window.MuResearch.claimSheet(claim, this.sourcesById()),
                from: event && event.currentTarget,
            });
        },
        matrix() {
            return window.MuResearch.matrix(window.MuResearch.claimsFor(this.claims, this.focusQuestion()), this.sources);
        },
        stanceGlyphs(cell) {
            return (cell || []).map(stance => this.vstyle("research_stance", stance).glyph).join("");
        },
        stanceWords(cell) {
            return (cell || []).map(stance => this.vstyle("research_stance", stance).label).join(", ");
        },
        toggleType(type) {
            const i = this.typeFilter.indexOf(type);
            if (i >= 0) this.typeFilter.splice(i, 1);
            else this.typeFilter.push(type);
        },
        isTypeActive(type) {
            return this.typeFilter.length === 0 || this.typeFilter.includes(type);
        },
        toggleSource(id) {
            this.expandedSourceId = this.expandedSourceId === id ? null : id;
        },
        isSourceExpanded(id) {
            return this.expandedSourceId === id;
        },
        stateSources() {
            if (this.sourceState === "candidate") return this.candidates;
            if (this.sourceState) return this.sources.filter(s => s.state === this.sourceState);
            return this.sources;
        },
        filteredSources() {
            return this.stateSources().filter(s => {
                if (this.typeFilter.length && !this.typeFilter.includes(s.source_type)) return false;
                if (!Alpine.store("modeWorkspace").matches(
                    s.title, s.url, s.source_type, s.origin, s.authors, s.topic
                )) return false;
                return true;
            });
        },
        // Sources grouped by question (or legacy topic), in first-seen order.
        groupedSources() {
            const order = [];
            const buckets = {};
            for (const s of this.filteredSources()) {
                const t = s.topic || "general";
                if (!(t in buckets)) {
                    buckets[t] = [];
                    order.push(t);
                }
                buckets[t].push(s);
            }
            return order.map(t => ({ topic: t, sources: buckets[t] }));
        },
        sourceKey(s) {
            return s.id ? `[^${s.id}]` : s.source_id;
        },
        sourceTypes() {
            return [...new Set(this.stateSources().map(s => s.source_type))].sort();
        },
        stateCount(state) {
            const counts = (this.coverage && this.coverage.sources) || {};
            if (!state) return this.sourceCount;
            return counts[state] || 0;
        },
        credibilityPct(score) {
            return Math.round((score || 0) * 100);
        },
        async copyBibliography() {
            try {
                await navigator.clipboard.writeText(this.bibliography);
            } catch (e) {
                console.warn("clipboard write failed", e);
            }
        },
    });

    // Context Observatory — current fingerprint + provider-call evolution.
    // One horizontal band per layer (L0..L5); each band gets a fixed hue
    // (so you can tell layers apart) and each cell's *brightness* encodes
    // how often that slice of the layer's text has changed between
    // snapshots (hash-based change frequency). Two render modes share one
    // backend payload (int grid 0=empty / 1..255=1+heat):
    //   heat  — hue=layer, lightness ∝ change frequency (default)
    //   layer — solid per-layer hue, uniform lightness
    // Refreshed each turn by refreshActivePanel() and each iteration by
    // the context_snapshot SSE event (pre_provider_call hook).
    Alpine.store("memory", {
        active: false,
        loaded: false,
        tab: "knowledge",     // durable Memory Ledger | live context observatory
        resolution: 128,
        view: "timeline",    // timeline | stream | churn | fingerprint
        cols: 128,
        rows: 128,
        layers: [],
        regions: [],       // layers plus the explicit available-capacity band
        grid: [],
        totalTokens: 0,
        contextLimit: 0,
        freeTokens: 0,
        fillPct: 0,
        _canvas: null,
        _timelineCanvas: null,
        _timelineObserver: null,
        _renderPending: false,
        timeline: { points: [], summary: {}, selectedId: null },
        // Per-turn model / context / cost analysis (GET /api/memory/turns; turn_analysis.js).
        turns: { data: null, loading: false, error: "" },
        timelineHover: { visible: false, x: 0, y: 0, point: null, layer: null },
        cellHover: { visible: false, x: 0, y: 0, row: 0, col: 0, index: 0, cellCount: 0, layer: "", hue: 0, heat: 0, changeCount: 0, tokens: 0, max: 0, chars: 0, content: "", loading: false },
        _hoverTimer: null,
        // Wash colours are CSS variables; canvas pixels are redrawn whenever
        // the theme changes (route_theme.js fires mucli-theme-change).
        init() {
            window.addEventListener("mucli-theme-change", () => this._scheduleRender());
        },
        // Layer swatch colour (G§1.4): the layer id picks its Wash layer
        // pigment (--wash-layer-L0 … L5); older payloads fall back to the
        // server hue map.
        layerColor(hue, id) {
            return muLayerColor(id, hue);
        },
        // Display-only view model for the Observatory's stacked layer bar and
        // compact ring. Never changes the L0–L5 contract: it orders and
        // proportions the layers the snapshot already reports against the
        // (drift-corrected) context limit.
        _layerOrder: MU_LAYER_IDS,
        layerSegments() {
            const layers = (this.layers || []).filter(layer => layer && layer.id !== "FREE" && Number(layer.tokens) > 0);
            const used = layers.reduce((sum, layer) => sum + Number(layer.tokens || 0), 0);
            const denom = Math.max(1, Number(this.contextLimit) || 0, used);
            const rank = id => {
                const index = this._layerOrder.indexOf(String(id));
                return index < 0 ? this._layerOrder.length : index;
            };
            return layers
                .slice()
                .sort((a, b) => rank(a.id) - rank(b.id))
                .map(layer => {
                    const pct = (Number(layer.tokens) / denom) * 100;
                    const names = (window.WASH && WASH.layerNames) || {};
                    return {
                        id: layer.id,
                        hue: layer.hue,
                        name: layer.name || names[layer.id] || layer.id,
                        tokens: Number(layer.tokens) || 0,
                        pct,
                        labelled: pct >= 6,
                        color: this.layerColor(layer.hue, layer.id),
                    };
                });
        },
        ringLevel() {
            const pct = Number(this.fillPct) || 0;
            return pct >= 85 ? "danger" : (pct >= 65 ? "caution" : "");
        },
        durable: {
            items: [],
            stats: {},
            query: "",
            scope: "auto",
            kind: "observation",
            newStatement: "",
            loading: false,
            error: "",
            selected: null,
            detail: null,
            recall: null,
        },
        review: {
            open: false,
            items: [],
            counts: {},
            loading: false,
            error: "",
        },

        _sessionParam() {
            const chat = Alpine.store("chat");
            const name = chat && chat.currentName ? chat.currentName : "";
            return name ? "session_name=" + encodeURIComponent(name) : "";
        },

        async loadDurable() {
            this.durable.loading = true;
            this.durable.error = "";
            try {
                const params = new URLSearchParams();
                const chat = Alpine.store("chat");
                if (chat && chat.currentName) params.set("session_name", chat.currentName);
                if (this.durable.query) params.set("q", this.durable.query);
                params.set("limit", "200");
                const r = await fetch("/api/v1/memories?" + params.toString());
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || "memory load failed (" + r.status + ")");
                this.durable.items = d.memories || [];
                this.durable.stats = d.stats || {};
            } catch (e) {
                this.durable.error = String(e || "memory load failed");
            } finally {
                this.durable.loading = false;
            }
        },

        async addMemory() {
            const statement = (this.durable.newStatement || "").trim();
            if (!statement) return;
            this.durable.error = "";
            try {
                const session = this._sessionParam();
                const r = await fetch("/api/v1/memories" + (session ? "?" + session : ""), {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        statement: statement,
                        scope: this.durable.scope,
                        kind: this.durable.kind,
                    }),
                });
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || "memory save failed (" + r.status + ")");
                this.durable.newStatement = "";
                await this.loadDurable();
            } catch (e) {
                this.durable.error = String(e || "memory save failed");
            }
        },

        async openMemory(memory) {
            this.durable.selected = memory;
            this.durable.detail = { loading: true };
            try {
                const session = this._sessionParam();
                const r = await fetch(
                    "/api/v1/memories/" + encodeURIComponent(memory.id)
                    + (session ? "?" + session : "")
                );
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || "memory detail failed (" + r.status + ")");
                this.durable.detail = d;
            } catch (e) {
                this.durable.detail = { error: String(e || "memory detail failed") };
            }
        },

        async editMemory(memory) {
            const statement = window.prompt("Edit durable memory", memory.statement || "");
            if (statement == null || !statement.trim() || statement.trim() === memory.statement) return;
            try {
                const session = this._sessionParam();
                const r = await fetch(
                    "/api/v1/memories/" + encodeURIComponent(memory.id)
                    + (session ? "?" + session : ""),
                    {
                        method: "PATCH",
                        headers: {
                            "Content-Type": "application/json",
                            "If-Match": memory.etag || "",
                        },
                        body: JSON.stringify({
                            changes: { statement: statement.trim() },
                            reason: "Memory Center edit",
                        }),
                    }
                );
                const d = await r.json();
                if (!r.ok) throw new Error(
                    typeof d.detail === "string" ? d.detail : JSON.stringify(d.detail)
                );
                await this.loadDurable();
            } catch (e) {
                this.durable.error = String(e || "memory edit failed");
            }
        },

        async memoryAction(memory, action) {
            if (action === "forget" && !window.confirm(
                "Forget permanently? Memory content, revisions and search indexes will be purged."
            )) return;
            try {
                const session = this._sessionParam();
                const r = await fetch(
                    "/api/v1/memories/" + encodeURIComponent(memory.id) + "/actions"
                    + (session ? "?" + session : ""),
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "If-Match": memory.etag || "",
                        },
                        body: JSON.stringify({ action: action }),
                    }
                );
                const d = await r.json();
                if (!r.ok) throw new Error(
                    d.detail || "memory " + action + " failed (" + r.status + ")"
                );
                this.durable.detail = null;
                this.durable.selected = null;
                await this.loadDurable();
            } catch (e) {
                this.durable.error = String(e || "memory " + action + " failed");
            }
        },

        async loadRecall() {
            try {
                const session = this._sessionParam();
                const r = await fetch(
                    "/api/v1/memory-recalls/last" + (session ? "?" + session : "")
                );
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || "no recall receipt yet");
                this.durable.recall = d.receipt;
            } catch (e) {
                this.durable.error = String(e || "recall receipt unavailable");
            }
        },

        reviewReasons() {
            return Object.keys(this.review.counts || {}).sort();
        },

        async loadReview() {
            this.review.loading = true;
            this.review.error = "";
            try {
                const session = this._sessionParam();
                const r = await fetch("/api/v1/memory-review" + (session ? "?" + session : ""));
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || "memory review failed (" + r.status + ")");
                this.review.items = d.items || [];
                this.review.counts = d.counts || {};
            } catch (e) {
                this.review.error = String(e || "memory review failed");
            } finally {
                this.review.loading = false;
            }
        },

        async toggleReview() {
            this.review.open = !this.review.open;
            if (this.review.open) await this.loadReview();
        },

        async archiveReviewed(target) {
            const body = Array.isArray(target) ? { ids: target } : { reason: target || "all" };
            this.review.error = "";
            try {
                const session = this._sessionParam();
                const r = await fetch(
                    "/api/v1/memory-review/archive" + (session ? "?" + session : ""),
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(body),
                    }
                );
                const d = await r.json();
                if (!r.ok) throw new Error(d.detail || "review archive failed (" + r.status + ")");
                await Promise.all([this.loadReview(), this.loadDurable()]);
            } catch (e) {
                this.review.error = String(e || "review archive failed");
            }
        },

        bindCanvas(canvas) {
            this._canvas = canvas;
            this.render();
        },

        bindTimelineCanvas(canvas) {
            this._timelineCanvas = canvas;
            if (window.ResizeObserver) {
                if (this._timelineObserver) this._timelineObserver.disconnect();
                this._timelineObserver = new ResizeObserver(() => this._scheduleRender());
                this._timelineObserver.observe(canvas);
            }
            this._scheduleRender();
        },

        async load() {
            await Promise.all([this.loadDurable(), this.loadContext()]);
        },

        async loadContext() {
            const res = this.resolution || 128;
            try {
                const session = this._sessionParam();
                const suffix = session ? "&" + session : "";
                const [stateResponse, timelineResponse] = await Promise.all([
                    fetch("/api/memory/state?cols=" + res + "&rows=" + res + suffix),
                    fetch("/api/memory/timeline?limit=360" + suffix),
                ]);
                const d = await stateResponse.json();
                if (!stateResponse.ok) throw new Error(d.detail || "context state unavailable");
                const history = await timelineResponse.json();
                if (!timelineResponse.ok) throw new Error(history.detail || "context timeline unavailable");
                this._apply(d);
                this.timeline.points = history.points || [];
                this.timeline.summary = history.summary || {};
                if (!this.timeline.selectedId && this.timeline.points.length) {
                    this.timeline.selectedId = this.timeline.points[this.timeline.points.length - 1].id;
                }
                this.loaded = true;
                this._scheduleRender();
            } catch (e) { console.error("memory.load", e); }
            this.loadTurns();
        },

        async loadTurns() {
            const session = this._sessionParam();
            this.turns.loading = true;
            try {
                const response = await fetch("/api/memory/turns?limit=200" + (session ? "&" + session : ""));
                const data = await response.json();
                if (!response.ok) throw new Error(data.detail || "turn analysis unavailable");
                this.turns.data = data;
                this.turns.error = "";
            } catch (e) {
                this.turns.error = String(e.message || e);
            } finally {
                this.turns.loading = false;
            }
        },

        // Switch render mode without a re-fetch — same int grid, different
        // lightness mapping. Triggers a redraw.
        setView(v) {
            if (!["timeline", "stream", "churn", "fingerprint"].includes(v)) return;
            this.view = v;
            this._scheduleRender();
        },

        // Apply a snapshot (from REST load() or a live SSE event) and
        // schedule a single render. Coalesces rapid iteration bursts via
        // requestAnimationFrame so we never draw more than once per frame.
        applySnapshot(snap) {
            this._apply(snap);
            if (snap.timeline_point && snap.timeline_point.id) {
                this.mergeTimelinePoint(snap.timeline_point);
            }
            this._scheduleRender();
        },

        mergeTimelinePoint(point) {
            const points = this.timeline.points || [];
            const index = points.findIndex(item => item.id === point.id);
            if (index >= 0) points.splice(index, 1, point);
            else points.push(point);
            if (points.length > 360) points.splice(0, points.length - 360);
            this.timeline.points = points;
            this.timeline.selectedId = point.id;
            this.recomputeTimelineSummary();
        },

        recomputeTimelineSummary() {
            const points = this.timeline.points || [];
            if (!points.length) {
                this.timeline.summary = { samples: 0, net_delta: 0, compactions: 0 };
                return;
            }
            const churn = {};
            for (const point of points) {
                for (const layer of (point.layers || [])) {
                    churn[layer.id] = (churn[layer.id] || 0) + (layer.changed_chunks || 0);
                }
            }
            let hottest = null;
            for (const id of Object.keys(churn)) {
                if (!hottest || churn[id] > churn[hottest]) hottest = id;
            }
            this.timeline.summary = {
                samples: points.length,
                first_tokens: points[0].total_tokens || 0,
                last_tokens: points[points.length - 1].total_tokens || 0,
                net_delta: (points[points.length - 1].total_tokens || 0) - (points[0].total_tokens || 0),
                peak_tokens: Math.max(...points.map(p => p.total_tokens || 0)),
                peak_fill_pct: Math.max(...points.map(p => p.fill_pct || 0)),
                compactions: points.filter(p => p.compaction).length,
                hottest_layer: hottest && churn[hottest] ? hottest : null,
                hottest_layer_changes: hottest ? churn[hottest] : 0,
                max_churn_score: Math.max(...points.map(p => p.churn_score || 0)),
            };
        },

        selectedTimelinePoint() {
            const points = this.timeline.points || [];
            return points.find(point => point.id === this.timeline.selectedId)
                || points[points.length - 1]
                || null;
        },

        selectTimelinePoint(point) {
            if (point) this.timeline.selectedId = point.id;
        },

        _apply(d) {
            this.active = !!d.active;
            this.cols = d.cols || this.resolution;
            this.rows = d.rows || this.resolution;
            this.layers = d.layers || [];
            this.regions = d.regions || this.layers;
            this.grid = d.grid || [];
            this.totalTokens = d.total_tokens || 0;
            this.contextLimit = d.context_limit || 0;
            this.freeTokens = d.free_tokens || 0;
            this.fillPct = d.fill_pct || 0;
        },

        _scheduleRender() {
            if (this._renderPending) return;
            this._renderPending = true;
            const run = () => {
                this._renderPending = false;
                this.render();
                this.renderTimeline();
            };
            (window.requestAnimationFrame || setTimeout)(run);
        },

        // row index → layer colour token. Built once per render from the
        // legend (each region carries row_start/row_end, its id and a hue).
        // Regions include the neutral FREE band, so unallocated capacity is
        // rendered rather than being mistaken for a tiny layer or omitted.
        _rowLayerMap() {
            const m = new Array(this.rows);
            for (const l of this.regions) {
                const token = muLayerToken(l.id, (typeof l.hue === "number") ? l.hue : 0);
                const end = Math.min(l.row_end || 0, this.rows);
                for (let i = l.row_start || 0; i < end; i++) m[i] = token;
            }
            return m;
        },

        _contextPalette() {
            const light = muWashTheme() === "paper";
            // Wash tokens (CSS custom properties), with the generated WASH
            // palette as the fallback when a variable is not resolvable.
            const wash = (name) => muCssToken(`--wash-${name}`,
                (window.WASH && WASH.color(name, light ? "paper" : "dusk")) || "");
            const mono = muCssToken("--wash-font-mono", "monospace");
            const font = `${muCssToken("--wash-type-caption-size", "12px")} ${mono}`;
            return {
                light,
                text: wash("ink"),
                textDim: wash("ink-3"),
                plot: wash("sunken"),
                grid: wash("hairline"),
                selection: wash("ink-2"),
                churnFill: muTokenAlpha("--wash-running-pigment", light ? .16 : .22),
                churnLine: wash("running-pigment"),
                compaction: wash("accent-pigment"),
                font,
                fontEmpty: `${muCssToken("--wash-type-label-size", "13px")} ${mono}`,
                // `token` is a --wash-layer-<id> name from muLayerToken().
                layer: (token, alpha) => muTokenAlpha(token, alpha),
            };
        },

        render() {
            const canvas = this._canvas;
            if (!canvas || !this.grid || !this.grid.length) return;
            const ctx = canvas.getContext("2d");
            const cols = this.cols;
            const rows = this.rows;
            if (canvas.width !== cols || canvas.height !== rows) {
                canvas.width = cols;
                canvas.height = rows;
            }
            ctx.clearRect(0, 0, cols, rows);
            const rowLayer = this._rowLayerMap();
            const heat = this.view !== "layer";
            const palette = this._contextPalette();
            for (let ri = 0; ri < rows; ri++) {
                const row = this.grid[ri];
                if (!row) continue;
                const layerToken = rowLayer[ri];
                if (layerToken == null) continue;  // outside any band → transparent
                for (let ci = 0; ci < cols; ci++) {
                    const v = row[ci];
                    if (!v) {
                        // Empty space is still space: a column with no text
                        // renders as a dim, desaturated layer hue so the
                        // band's full extent stays visible.
                        ctx.fillStyle = palette.layer(layerToken, palette.light ? .08 : .1);
                    } else {
                        // v is 1..255: 1 = present & stable, 255 = churning.
                        const t = (v - 1) / 254;     // 0..1 change frequency
                        const alpha = heat ? .22 + .78 * t : .72;
                        ctx.fillStyle = palette.layer(layerToken, alpha);
                    }
                    ctx.fillRect(ci, ri, 1, 1);
                }
            }
        },

        _timelineGeometry(canvas) {
            const rect = canvas.getBoundingClientRect();
            const width = Math.max(280, Math.round(rect.width || 0));
            const height = Math.max(220, Math.round(rect.height || 0));
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
                canvas.width = Math.round(width * dpr);
                canvas.height = Math.round(height * dpr);
            }
            const ctx = canvas.getContext("2d");
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            return {
                ctx, width, height,
                left: 48, right: 12, top: 14, bottom: 28,
                plotWidth: width - 60, plotHeight: height - 42,
            };
        },

        _visibleTimelinePoints(width) {
            const points = this.timeline.points || [];
            const maxPoints = Math.max(16, Math.floor((width - 60) / 7));
            return points.slice(-maxPoints);
        },

        _timelineBase(g, points) {
            const { ctx, width, height, left, top, plotWidth, plotHeight } = g;
            const palette = this._contextPalette();
            ctx.clearRect(0, 0, width, height);
            ctx.fillStyle = palette.plot;
            ctx.fillRect(left, top, plotWidth, plotHeight);
            ctx.strokeStyle = palette.grid;
            ctx.lineWidth = 1;
            for (let i = 0; i <= 4; i++) {
                const y = top + plotHeight * i / 4 + .5;
                ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + plotWidth, y); ctx.stroke();
            }
            ctx.fillStyle = palette.textDim;
            ctx.font = palette.font;
            ctx.textAlign = "left";
            if (points.length) {
                ctx.fillText("call " + points[0].id, left, height - 8);
                const end = "call " + points[points.length - 1].id;
                ctx.textAlign = "right";
                ctx.fillText(end, left + plotWidth, height - 8);
            }
        },

        renderTimeline() {
            const canvas = this._timelineCanvas;
            if (!canvas || this.view === "fingerprint") return;
            const g = this._timelineGeometry(canvas);
            const points = this._visibleTimelinePoints(g.width);
            this._timelineBase(g, points);
            if (!points.length) {
                const emptyPalette = this._contextPalette();
                g.ctx.fillStyle = emptyPalette.textDim;
                g.ctx.font = emptyPalette.fontEmpty;
                g.ctx.textAlign = "center";
                g.ctx.fillText("waiting for the first provider call", g.left + g.plotWidth / 2, g.top + g.plotHeight / 2);
                return;
            }
            if (this.view === "stream") this._drawContextStream(g, points);
            else if (this.view === "churn") this._drawContextChurn(g, points);
            else this._drawContextHeatmap(g, points);
            this._drawTimelineSelection(g, points);
        },

        _drawContextHeatmap(g, points) {
            const { ctx, left, top, plotWidth, plotHeight } = g;
            const palette = this._contextPalette();
            const rows = this.layers.length || 8;
            const rowHeight = plotHeight / rows;
            const cellWidth = plotWidth / points.length;
            const fallback = MU_LAYER_IDS.map(id => ({ id }));
            const legend = this.layers.length ? this.layers : fallback;
            for (let row = 0; row < legend.length; row++) {
                const layerMeta = legend[row];
                const y = top + row * rowHeight;
                ctx.fillStyle = palette.textDim;
                ctx.font = palette.font;
                ctx.textAlign = "right";
                ctx.fillText(layerMeta.id, left - 8, y + rowHeight * .62);
                for (let col = 0; col < points.length; col++) {
                    const pointLayer = (points[col].layers || []).find(item => item.id === layerMeta.id) || {};
                    const ratio = Number(pointLayer.change_ratio || 0);
                    const occupied = Number(pointLayer.tokens || 0) > 0;
                    const alpha = pointLayer.changed
                        ? Math.min(.96, (palette.light ? .38 : .28) + ratio * (palette.light ? .58 : .68))
                        : (occupied ? (palette.light ? .18 : .105) : (palette.light ? .055 : .035));
                    const inset = Math.min(1.5, cellWidth * .14);
                    ctx.fillStyle = palette.layer(muLayerToken(layerMeta.id, layerMeta.hue || 0), alpha);
                    ctx.fillRect(
                        left + col * cellWidth + inset,
                        y + 1.5,
                        Math.max(1, cellWidth - inset * 2),
                        Math.max(1, rowHeight - 3),
                    );
                }
            }
        },

        _drawContextStream(g, points) {
            const { ctx, left, top, plotWidth, plotHeight } = g;
            const palette = this._contextPalette();
            const layerIds = MU_LAYER_IDS;
            const peak = Math.max(1, ...points.map(point => point.total_tokens || 0));
            const xAt = index => left + (points.length === 1 ? plotWidth : index * plotWidth / (points.length - 1));
            const cumulative = points.map(() => 0);
            for (const layerId of layerIds) {
                const lower = cumulative.slice();
                const upper = points.map((point, index) => {
                    const layer = (point.layers || []).find(item => item.id === layerId);
                    cumulative[index] += layer ? (layer.tokens || 0) : 0;
                    return cumulative[index];
                });
                ctx.beginPath();
                for (let i = 0; i < points.length; i++) {
                    const y = top + plotHeight - upper[i] / peak * plotHeight;
                    if (i === 0) ctx.moveTo(xAt(i), y); else ctx.lineTo(xAt(i), y);
                }
                for (let i = points.length - 1; i >= 0; i--) {
                    const y = top + plotHeight - lower[i] / peak * plotHeight;
                    ctx.lineTo(xAt(i), y);
                }
                ctx.closePath();
                ctx.fillStyle = palette.layer(muLayerToken(layerId), palette.light ? .55 : .6);
                ctx.fill();
            }
            ctx.fillStyle = palette.textDim;
            ctx.font = palette.font;
            ctx.textAlign = "left";
            ctx.fillText(peak.toLocaleString() + " tok peak", left + 6, top + 13);
        },

        _drawContextChurn(g, points) {
            const { ctx, left, top, plotWidth, plotHeight } = g;
            const palette = this._contextPalette();
            const maxChurn = Math.max(10, ...points.map(point => point.churn_score || 0));
            const xAt = index => left + (points.length === 1 ? plotWidth : index * plotWidth / (points.length - 1));
            const yAt = value => top + plotHeight - (value / maxChurn) * plotHeight;
            ctx.beginPath();
            ctx.moveTo(xAt(0), top + plotHeight);
            points.forEach((point, index) => ctx.lineTo(xAt(index), yAt(point.churn_score || 0)));
            ctx.lineTo(xAt(points.length - 1), top + plotHeight);
            ctx.closePath();
            ctx.fillStyle = palette.churnFill;
            ctx.fill();
            ctx.beginPath();
            points.forEach((point, index) => {
                const x = xAt(index), y = yAt(point.churn_score || 0);
                if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            });
            ctx.strokeStyle = palette.churnLine;
            ctx.lineWidth = 2;
            ctx.stroke();
            for (let index = 0; index < points.length; index++) {
                if (!points[index].compaction) continue;
                const x = xAt(index);
                ctx.strokeStyle = palette.compaction;
                ctx.setLineDash([3, 4]);
                ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + plotHeight); ctx.stroke();
                ctx.setLineDash([]);
            }
            ctx.fillStyle = palette.textDim;
            ctx.font = palette.font;
            ctx.textAlign = "left";
            ctx.fillText(maxChurn.toFixed(1) + "% peak churn", left + 6, top + 13);
        },

        _drawTimelineSelection(g, points) {
            const index = points.findIndex(point => point.id === this.timeline.selectedId);
            if (index < 0) return;
            const cellWidth = g.plotWidth / points.length;
            const x = g.left + (index + .5) * cellWidth;
            g.ctx.strokeStyle = this._contextPalette().selection;
            g.ctx.lineWidth = 1;
            g.ctx.beginPath(); g.ctx.moveTo(x, g.top); g.ctx.lineTo(x, g.top + g.plotHeight); g.ctx.stroke();
        },

        hoverTimeline(event) {
            const canvas = this._timelineCanvas;
            if (!canvas || !(this.timeline.points || []).length) return;
            const rect = canvas.getBoundingClientRect();
            const width = Math.max(280, rect.width);
            const points = this._visibleTimelinePoints(width);
            const plotLeft = 48;
            const plotWidth = width - 60;
            const localX = event.clientX - rect.left;
            if (localX < plotLeft || localX > plotLeft + plotWidth) return this.clearTimelineHover();
            const index = Math.min(points.length - 1, Math.max(0, Math.floor((localX - plotLeft) / plotWidth * points.length)));
            const point = points[index];
            let layer = null;
            if (this.view === "timeline") {
                const localY = event.clientY - rect.top;
                const row = Math.floor((localY - 14) / ((Math.max(220, rect.height) - 42) / 8));
                if (row >= 0 && row < 8) layer = (point.layers || [])[row] || null;
            }
            this.timelineHover = {
                visible: true,
                x: Math.min(width - 210, Math.max(8, localX + 12)),
                y: Math.max(8, event.clientY - rect.top + 12),
                point,
                layer,
            };
        },

        selectTimelineHover() {
            if (this.timelineHover.point) this.selectTimelinePoint(this.timelineHover.point);
        },

        clearTimelineHover() { this.timelineHover.visible = false; },

        hoverCell(event) {
            const canvas = this._canvas;
            if (!canvas || !this.grid.length) return;
            const rect = canvas.getBoundingClientRect();
            const col = Math.min(this.cols - 1, Math.max(0, Math.floor((event.clientX - rect.left) / rect.width * this.cols)));
            const row = Math.min(this.rows - 1, Math.max(0, Math.floor((event.clientY - rect.top) / rect.height * this.rows)));
            const region = (this.regions || []).find(r => row >= r.row_start && row < r.row_end);
            if (!region) return this.clearHover();
            const index = (row - region.row_start) * this.cols + col;
            const key = `${region.id}:${row}:${col}:${this.cols}:${this.rows}`;
            if (this.cellHover.key === key) return;
            if (this._hoverTimer) clearTimeout(this._hoverTimer);
            this.cellHover = { visible: true, key, x: event.clientX - rect.left + 12, y: event.clientY - rect.top + 12, row, col, index, cellCount: (region.row_end - region.row_start) * this.cols, layer: region.id, hue: region.hue || 0, heat: (this.grid[row] || [])[col] || 0, changeCount: region.change_count || 0, tokens: region.tokens || 0, max: region.max || 0, chars: 0, content: "", loading: region.id !== "FREE" };
            if (region.id === "FREE") return;
            this._hoverTimer = setTimeout(async () => {
                try {
                    const session = this._sessionParam();
                    const r = await fetch(`/api/memory/cell?layer=${encodeURIComponent(region.id)}&cols=${this.cols}&rows=${this.rows}&row=${row}&col=${col}${session ? "&" + session : ""}`);
                    const d = await r.json();
                    if (this.cellHover.key === key) Object.assign(this.cellHover, { content: d.content || "", chars: d.chars || 0, loading: false });
                } catch (e) { if (this.cellHover.key === key) this.cellHover.loading = false; }
            }, 120);
        },

        clearHover() {
            if (this._hoverTimer) clearTimeout(this._hoverTimer);
            this._hoverTimer = null;
            this.cellHover.visible = false;
        },

        // ---- Layer-content modal ----
        // Clicking a layer in the legend opens an overlay with the actual
        // text the harness injects for that layer, fetched on demand from
        // /api/memory/content. The body is plain preformatted text so it
        // selects + copies cleanly (the model's real view, not a re-render).
        layerModal: {
            open: false,
            id: "",
            name: "",
            hue: 0,
            content: "",
            tokens: 0,
            chars: 0,
            loading: false,
            error: "",
            copied: false,
        },

        async openLayer(l) {
            // Seed the header immediately from the legend entry so the modal
            // isn't blank while the content fetch is in flight.
            this.layerModal = {
                open: true,
                id: l.id || "",
                name: l.name || l.id || "",
                hue: (typeof l.hue === "number") ? l.hue : 0,
                content: "",
                tokens: l.tokens || 0,
                chars: 0,
                loading: true,
                error: "",
                copied: false,
            };
            try {
                const session = this._sessionParam();
                const r = await fetch(
                    `/api/memory/content?layer=${encodeURIComponent(l.id || "")}${session ? "&" + session : ""}`
                );
                const d = await r.json();
                this.layerModal.content = d.content || "";
                this.layerModal.tokens = (d.tokens != null) ? d.tokens : this.layerModal.tokens;
                this.layerModal.chars = d.chars || 0;
                if (d.name) this.layerModal.name = d.name;
                if (typeof d.hue === "number") this.layerModal.hue = d.hue;
                this.layerModal.error = d.error || "";
            } catch (e) {
                this.layerModal.error = String(e || "fetch failed");
            } finally {
                this.layerModal.loading = false;
            }
        },

        closeLayer() { this.layerModal.open = false; },

        async copyLayer() {
            const text = this.layerModal.content || "";
            if (!text) return;
            // Prefer the async Clipboard API; fall back to a hidden textarea
            // + execCommand for non-secure contexts (http) where it's gated.
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(text);
                } else {
                    const ta = document.createElement("textarea");
                    ta.value = text;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand("copy");
                    document.body.removeChild(ta);
                }
                this.layerModal.copied = true;
                setTimeout(() => { this.layerModal.copied = false; }, 1500);
            } catch (e) { /* clipboard blocked — selection still works manually */ }
        },
    });

    Alpine.store("confirm", {
        // Small inline confirm-popover anchored near the click coords.
        // Replaces window.confirm() so we don't pop a native modal that
        // blocks the page; just a quiet "are you sure" bubble next to
        // the action button.
        open: false,
        x: 0,
        y: 0,
        message: "",
        danger: false,
        _onConfirm: null,

        ask(message, event, onConfirm, opts) {
            this.message = String(message || "");
            this.danger = !!(opts && opts.danger);
            this._onConfirm = typeof onConfirm === "function" ? onConfirm : null;
            // Anchor to the click coords; clamp inside the viewport so
            // edge-of-screen clicks don't push the popover off-screen.
            const w = window.innerWidth, h = window.innerHeight;
            const px = Math.min((event && event.clientX) || 0, w - 240);
            const py = Math.min((event && event.clientY) || 0, h - 100);
            this.x = Math.max(8, px);
            this.y = Math.max(8, py);
            this.open = true;
        },
        confirm() {
            const cb = this._onConfirm;
            this._onConfirm = null;
            this.open = false;
            if (cb) {
                try { cb(); } catch (e) { console.error("confirm cb", e); }
            }
        },
        cancel() {
            this._onConfirm = null;
            this.open = false;
        },
    });

    Alpine.store("fileBrowser", {
        open: false,
        mode: "folder",       // "folder" or "file"
        path: "",
        parent: "",
        entries: [],
        loading: false,
        _onSelect: null,

        async show(mode, onSelect, startPath) {
            this.mode = mode || "folder";
            this._onSelect = typeof onSelect === "function" ? onSelect : null;
            this.open = true;
            await this.navigate(startPath || "~");
        },
        async navigate(path) {
            this.loading = true;
            try {
                const r = await fetch(`/api/browse?path=${encodeURIComponent(path)}`);
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    console.warn("browse failed:", d.detail || r.status);
                    return;
                }
                const d = await r.json();
                this.path = d.path;
                this.parent = d.parent;
                this.entries = d.entries || [];
            } catch (e) {
                console.error("fileBrowser.navigate", e);
            } finally {
                this.loading = false;
            }
        },
        up() {
            if (this.parent && this.parent !== this.path) this.navigate(this.parent);
        },
        select(entry) {
            if (entry.is_dir && this.mode === "file") {
                this.navigate(entry.path);
                return;
            }
            if (entry.is_dir && this.mode === "folder") {
                this.navigate(entry.path);
                return;
            }
            // File selected in file mode
            if (!entry.is_dir && this.mode === "file") {
                const cb = this._onSelect;
                this._onSelect = null;
                this.open = false;
                if (cb) cb(entry.path);
            }
        },
        selectCurrent() {
            if (this.mode !== "folder") return;
            const cb = this._onSelect;
            this._onSelect = null;
            this.open = false;
            if (cb) cb(this.path);
        },
        cancel() {
            this._onSelect = null;
            this.open = false;
        },
        formatSize(bytes) {
            if (bytes === null || bytes === undefined) return "";
            if (bytes < 1024) return bytes + " B";
            if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " K";
            return (bytes / 1048576).toFixed(1) + " M";
        },

        // --- create folder ---
        creatingFolder: false,
        newFolderName: "",

        startCreateFolder() {
            this.creatingFolder = true;
            this.newFolderName = "";
        },
        async confirmCreateFolder() {
            const name = (this.newFolderName || "").trim();
            if (!name) { this.cancelCreateFolder(); return; }
            try {
                const r = await fetch("/api/browse/mkdir", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: this.path, name }),
                });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    alert(d.detail || `create folder failed (${r.status})`);
                    return;
                }
                this.creatingFolder = false;
                this.newFolderName = "";
                await this.navigate(this.path);
            } catch (e) {
                console.error("fileBrowser.confirmCreateFolder", e);
            }
        },
        cancelCreateFolder() {
            this.creatingFolder = false;
            this.newFolderName = "";
        },
    });

    Alpine.store("inspector", {
        open: false,
        tab: "workspace",   // workspace | memory | stats | settings
        // ----- workspace
        workspace: { folders: [], cwd: "", newPath: "" },
        async loadWorkspace() {
            const r = await fetch("/api/workspace");
            const d = await r.json();
            this.workspace.folders = d.folders || [];
            this.workspace.cwd = d.cwd || "";
        },
        async addWorkspace() {
            const path = (this.workspace.newPath || "").trim();
            if (!path) return;
            const r = await fetch("/api/workspace", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path }),
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                alert(d.detail || `add failed (${r.status})`);
                return;
            }
            this.workspace.newPath = "";
            await this.loadWorkspace();
        },
        async removeWorkspace(p) {
            await fetch(`/api/workspace?path=${encodeURIComponent(p)}`, { method: "DELETE" });
            await this.loadWorkspace();
        },

        // ----- memory
        memory: { taskMemory: [], scratchpad: [], query: "", results: null },
        async loadMemory() {
            const r = await fetch("/api/memory");
            const d = await r.json();
            this.memory.taskMemory = d.task_memory || [];
            this.memory.scratchpad = d.scratchpad || [];
            this.memory.results = null;
        },
        async searchMemory() {
            const q = (this.memory.query || "").trim();
            if (!q) { this.memory.results = null; return; }
            const r = await fetch(`/api/memory/search?q=${encodeURIComponent(q)}`);
            const d = await r.json();
            this.memory.results = d.results || [];
        },
        async deleteMemory(id) {
            await fetch(`/api/memory/${id}`, { method: "DELETE" });
            await this.loadMemory();
            if (this.memory.query) await this.searchMemory();
        },
        async clearMemory() {
            await fetch("/api/memory/clear", { method: "POST" });
            await this.loadMemory();
        },

        // ----- stats
        stats: null,
        async loadStats() {
            const r = await fetch("/api/stats");
            this.stats = await r.json();
        },

        // ----- variables (settings)
        // The server returns {groups:[{name, variables:[...]}]} so the
        // UI can render each category as a collapsible submenu.
        variables: { groups: [] },
        varFilter: "",
        // group name → bool. Collapsed by default; user toggles per group.
        openGroups: {},
        // Default model for spawned sub-agents ("" = inherit parent model).
        // Populated from the variables list so the picker stays in sync
        // with /set and the inspector settings tab.
        subagentModel: "",
        // Ollama local/cloud first-class toggle. `ollamaMode` is the UI
        // selection ("local" | "cloud"); `ollamaApiKey` is the password
        // field value (empty until the user types — the real key is never
        // echoed back by the API); `ollamaKeySet` reflects whether a key
        // is already stored (from the variable entry's `is_set`).
        ollamaMode: "local",
        ollamaApiKey: "",
        ollamaKeySet: false,
        localBaseUrl: "http://127.0.0.1:8080/v1",
        localApiKey: "",
        localKeySet: false,
        modelError: "",
        loadingModels: false,
        modelRequest: 0,

        async loadVariables() {
            const r = await fetch("/api/variables");
            const d = await r.json();
            this.variables.groups = d.groups || [];
            // Seed any new groups as collapsed; preserve the user's
            // existing per-group toggle state across refreshes.
            for (const g of this.variables.groups) {
                if (!(g.name in this.openGroups)) this.openGroups[g.name] = false;
            }
            // Reflect the current subagent_model value in the picker.
            this.subagentModel = this._readVariable("subagent_model") || "";
        },
        _readVariable(key) {
            for (const g of this.variables.groups || []) {
                for (const v of g.variables || []) {
                    if (v.key === key) return v.value;
                }
            }
            return null;
        },
        _readVariableEntry(key) {
            for (const g of this.variables.groups || []) {
                for (const v of g.variables || []) {
                    if (v.key === key) return v;
                }
            }
            return null;
        },
        async onSubagentModelChange() {
            // Empty = inherit parent model → reset to the schema default ("").
            const chosen = this.subagentModel;
            const ok = chosen
                ? await this.setVariable("subagent_model", chosen)
                : await this.resetVariable("subagent_model");
            if (ok) {
                Alpine.store("toast").show(
                    chosen
                        ? `subagent model → ${chosen}`
                        : "subagent model → inherit parent",
                    "success",
                );
            }
        },
        toggleGroup(name) {
            this.openGroups[name] = !this.openGroups[name];
        },
        groupLabel(name) {
            return ({
                "speed & effort": "Speed & effort",
                "openai": "OpenAI",
                "ollama": "Ollama",
                "provider retry": "Provider retry",
                "context budgets": "Context budgets",
                "loop mode": "Loop mode",
            })[name] || name;
        },
        groupNote(name) {
            return ({
                "speed & effort": "Lower effort = faster turns with less thinking. Each provider maps it: Anthropic effort, OpenAI reasoning_effort, Ollama think.",
                "ollama": "Cloud models (ollama.com or a :cloud tag) never use num_ctx or keep_alive. Local models always get one fixed num_ctx of at least 64k so the daemon never reloads them.",
                "openai": "auto uses the Responses API for reasoning models, so their reasoning carries across tool calls.",
            })[name] || "";
        },
        isGroupOpen(name) {
            // While the filter is active, auto-expand any group that has
            // matching entries so the user can actually see the results.
            const q = (this.varFilter || "").trim().toLowerCase();
            if (q) {
                const group = this.variables.groups.find(g => g.name === name);
                if (!group) return false;
                return group.variables.some(v => v.key.toLowerCase().includes(q));
            }
            return !!this.openGroups[name];
        },
        async setVariable(key, value) {
            const r = await fetch(`/api/variables/${encodeURIComponent(key)}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ value }),
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(
                    d.detail || `set failed (${r.status})`,
                    "error",
                );
                return false;
            }
            await this.loadVariables();
            if (key === "plan_mode") Alpine.store("planMode").apply(value === true || value === "true");
            return true;
        },
        async resetVariable(key) {
            const r = await fetch(`/api/variables/${encodeURIComponent(key)}`, { method: "DELETE" });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(
                    d.detail || `reset failed (${r.status})`,
                    "error",
                );
                return false;
            }
            await this.loadVariables();
            return true;
        },

        // ----- provider/model switching
        providers: [],
        models: [],
        currentProvider: "",
        currentModel: "",
        async loadProviders() {
            const r = await fetch("/api/providers");
            const d = await r.json();
            this.providers = d.providers || [];
            await this.loadCurrentProvider();
        },
        async loadCurrentProvider() {
            const r = await fetch("/api/providers/current");
            const d = await r.json();
            this.currentProvider = d.provider || "";
            this.currentModel = d.model || "";
            this.ollamaKeySet = !!d.ollama_api_key_set;
            this.localBaseUrl = d.local_base_url || "http://127.0.0.1:8080/v1";
            this.localKeySet = !!d.local_api_key_set;
            this.localApiKey = "";
            if (this.currentProvider === "ollama") {
                await this._loadOllamaState();
            }
            if (this.currentProvider) {
                await this.loadModels(this.currentProvider);
            }
        },
        async _loadOllamaState() {
            // Ensure the variables list is fresh so we can read the stored
            // ollama_mode / ollama_host / ollama_api_key entries.
            if (!this.variables.groups.length) {
                try { await this.loadVariables(); } catch (_) {}
            }
            const host = this._readVariable("ollama_host") || "";
            const modeVar = this._readVariable("ollama_mode") || "";
            const keyEntry = this._readVariableEntry("ollama_api_key");
            // The endpoint additionally knows about OLLAMA_API_KEY inherited
            // by mucli. Keep that usable without ever returning the secret to
            // the browser; the password field remains visually masked.
            this.ollamaKeySet = this.ollamaKeySet || !!(keyEntry && keyEntry.is_set);
            this.ollamaApiKey = "";
            // Infer the toggle position: an ollama.com host → cloud;
            // else an explicit "cloud" mode → cloud; else "local" (the
            // "auto" legacy default maps to local in the UI).
            if (host.includes("ollama.com")) {
                this.ollamaMode = "cloud";
            } else if (modeVar === "cloud") {
                this.ollamaMode = "cloud";
            } else {
                this.ollamaMode = "local";
            }
        },
        _ollamaDiscoveryParams() {
            // Belt-and-suspenders: pass the chosen mode + key to the
            // discovery endpoint so the dropdown matches the target the
            // running provider will use (the backend also falls back to
            // the active session's variables).
            if (this.currentProvider !== "ollama") return "";
            const parts = [];
            parts.push(`ollama_mode=${encodeURIComponent(this.ollamaMode)}`);
            if (this.ollamaApiKey) {
                parts.push(`ollama_api_key=${encodeURIComponent(this.ollamaApiKey)}`);
            }
            return `?${parts.join("&")}`;
        },
        localConnection() {
            const body = { local_base_url: this.localBaseUrl };
            if (this.localApiKey) body.local_api_key = this.localApiKey;
            return body;
        },
        async loadModels(provider) {
            const request = ++this.modelRequest;
            this.loadingModels = true;
            this.modelError = "";
            try {
                const suffix = provider === "ollama" ? this._ollamaDiscoveryParams() : "";
                const r = provider === "local"
                    ? await fetch("/api/providers/local/discover", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(this.localConnection())})
                    : await fetch(`/api/providers/${encodeURIComponent(provider)}/models${suffix}`);
                const d = await r.json();
                if (request !== this.modelRequest) return;
                this.models = d.models || [];
                this.modelError = d.error || d.detail || (!r.ok ? "Model discovery failed." : "");
            } catch (_) {
                if (request === this.modelRequest) { this.models = []; this.modelError = "Unable to reach the model discovery service."; }
            } finally {
                if (request === this.modelRequest) this.loadingModels = false;
            }
        },
        async onProviderChange() {
            // provider dropdown changed — reload models for new provider
            this.currentModel = "";
            this.models = [];
            if (this.currentProvider === "ollama") {
                await this._loadOllamaState();
            }
            if (this.currentProvider) {
                await this.loadModels(this.currentProvider);
            }
        },
        async onOllamaModeChange(mode) {
            this.ollamaMode = mode;
            // Cloud pins the host to ollama.com; local clears the host
            // override so OLLAMA_HOST env / localhost applies (a custom
            // daemon set via the inspector `ollama_host` field is
            // preserved until the user explicitly picks a mode).
            await this.setVariable("ollama_mode", mode);
            await this.setVariable(
                "ollama_host",
                mode === "cloud" ? "https://ollama.com" : "",
            );
            this.currentModel = "";
            this.models = [];
            // Cloud with no key can't list models — wait for the user to
            // enter one (onOllamaKeyChange reloads).
            if (mode === "cloud" && !this.ollamaApiKey && !this.ollamaKeySet) {
                Alpine.store("toast").show(
                    "cloud selected — enter an API key to list models.",
                    "info",
                );
                return;
            }
            await this.loadModels("ollama");
        },
        async onOllamaKeyChange() {
            // The field is empty on load (the API never echoes the key),
            // so only act when the user actually typed something. An
            // empty submit clears the stored key.
            const value = this.ollamaApiKey || "";
            await this.setVariable("ollama_api_key", value);
            this.ollamaKeySet = value !== "";
            this.currentModel = "";
            this.models = [];
            if (this.ollamaMode === "cloud" && !value) {
                Alpine.store("toast").show(
                    "API key cleared — cloud needs a key to list models.",
                    "info",
                );
                return;
            }
            await this.loadModels("ollama");
        },
        // The active provider's model list, with `extra` (the currently
        // bound value) guaranteed to be present + first. A loaded session's
        // model sometimes isn't in the fetched list (e.g. an elided
        // `:latest` tag, or a transient listing failure) — without this the
        // <select> can't match its bound value and falls back to the "—"
        // placeholder even though a model IS loaded.
        modelOptions(extra) {
            const out = [];
            const seen = new Set();
            const add = (m) => {
                if (m && !seen.has(m)) { seen.add(m); out.push(m); }
            };
            add(extra);
            for (const m of this.models || []) add(m);
            return out;
        },
        async onModelChange() {
            if (!this.currentProvider || !this.currentModel) return;
            const body = {
                provider: this.currentProvider,
                model: this.currentModel,
            };
            if (this.currentProvider === "local") Object.assign(body, this.localConnection());
            // For ollama, carry the chosen mode + key (and the derived
            // host) so the hot-swapped provider starts on the right
            // endpoint with the right auth, and they persist for reload.
            if (this.currentProvider === "ollama") {
                body.ollama_mode = this.ollamaMode;
                body.ollama_host =
                    this.ollamaMode === "cloud" ? "https://ollama.com" : "";
                if (this.ollamaApiKey) body.ollama_api_key = this.ollamaApiKey;
            }
            const r = await fetch("/api/providers/switch", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(
                    d.detail || `switch failed (${r.status})`,
                    "error",
                );
                return;
            }
            // Persist the switched model so the picker stays in sync and
            // a reload restores it (the backend already persisted it).
            this.currentModel = (await r.json().catch(() => ({}))).model || this.currentModel;
            Alpine.store("effort").load();
            Alpine.store("toast").show(
                `model → ${this.currentModel} (${this.currentProvider})`,
                "success",
            );
        },

        // ----- shell
        async openDrawer() {
            // The header control is settings-first; workspace, memory, and
            // stats remain available as tabs in the centered modal.
            this.tab = "settings";
            this.open = true;
            await this.refreshActiveTab();
        },
        close() { this.open = false; },
        async setTab(name) {
            this.tab = name;
            await this.refreshActiveTab();
        },
        async refreshActiveTab() {
            switch (this.tab) {
                case "workspace": await this.loadWorkspace(); break;
                case "memory":    await this.loadMemory(); break;
                case "stats":     await this.loadStats(); break;
                case "settings":  await this.loadVariables(); break;
            }
        },
        filteredVariables() {
            // Returns the same {groups: [...]} shape the template
            // expects. When a filter is active, each group's variables
            // are narrowed to matching keys, and empty groups drop out.
            const q = (this.varFilter || "").trim().toLowerCase();
            if (!q) return this.variables.groups;
            return this.variables.groups
                .map(g => ({
                    name: g.name,
                    variables: g.variables.filter(v => v.key.toLowerCase().includes(q)),
                }))
                .filter(g => g.variables.length > 0);
        },
    });

    // ── TTS (text-to-speech) ─────────────────────────────────────
    Alpine.store("tts", {
        enabled: false,
        playing: false,
        loading: false,
        currentMessageId: null,
        _audio: null,
        _voice: "",

        async load() {
            try {
                const r = await fetch("/api/variables");
                const d = await r.json();
                for (const g of (d.groups || [])) {
                    for (const v of (g.variables || [])) {
                        if (v.key === "tts_enabled") { this.enabled = !!v.value; }
                        if (v.key === "tts_voice") { this._voice = v.value || ""; }
                    }
                }
            } catch (e) { /* non-fatal */ }
        },

        async speak(text, messageId) {
            if (this.playing && this.currentMessageId === messageId) {
                this.stop();
                return;
            }
            this.stop();
            this.loading = true;
            this.currentMessageId = messageId;
            try {
                const resp = await fetch("/api/audio/tts", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ text, voice: this._voice || undefined }),
                });
                if (!resp.ok) {
                    const d = await resp.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || `TTS failed (${resp.status})`, "error");
                    this.loading = false;
                    this.currentMessageId = null;
                    return;
                }
                const blob = await resp.blob();
                const url = URL.createObjectURL(blob);
                this._audio = new Audio(url);
                this._audio.onended = () => { this._reset(); };
                this._audio.onerror = () => {
                    Alpine.store("toast").show("Audio playback failed", "error");
                    this._reset();
                };
                this.loading = false;
                this.playing = true;
                await this._audio.play();
            } catch (e) {
                Alpine.store("toast").show(`TTS error: ${e}`, "error");
                this._reset();
            }
        },

        stop() {
            if (this._audio) {
                this._audio.pause();
                this._audio.currentTime = 0;
                URL.revokeObjectURL(this._audio.src);
                this._audio = null;
            }
            this._reset();
        },

        _reset() {
            this.playing = false;
            this.loading = false;
            this.currentMessageId = null;
        },

        isSpeaking(messageId) {
            return this.playing && this.currentMessageId === messageId;
        },

        isLoading(messageId) {
            return this.loading && this.currentMessageId === messageId;
        },
    });

    // ── STT (speech-to-text) ──────────────────────────────────────
    Alpine.store("stt", {
        enabled: false,
        recording: false,
        loading: false,
        _mediaRecorder: null,
        _chunks: [],

        async load() {
            try {
                const r = await fetch("/api/variables");
                const d = await r.json();
                for (const g of (d.groups || [])) {
                    for (const v of (g.variables || [])) {
                        if (v.key === "stt_enabled") { this.enabled = !!v.value; }
                    }
                }
            } catch (e) { /* non-fatal */ }
        },

        async toggleRecording() {
            if (this.recording) {
                this.stopRecording();
                return;
            }
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                Alpine.store("toast").show("Microphone not supported in this browser", "error");
                return;
            }
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                this._chunks = [];
                this._mediaRecorder = new MediaRecorder(stream);
                this._mediaRecorder.ondataavailable = (e) => {
                    if (e.data.size > 0) this._chunks.push(e.data);
                };
                this._mediaRecorder.onstop = () => {
                    this._sendForTranscription();
                    stream.getTracks().forEach(t => t.stop());
                };
                this._mediaRecorder.start();
                this.recording = true;
            } catch (e) {
                Alpine.store("toast").show(`Microphone access denied: ${e}`, "error");
            }
        },

        stopRecording() {
            if (this._mediaRecorder && this._mediaRecorder.state !== "inactive") {
                this._mediaRecorder.stop();
            }
            this.recording = false;
        },

        async _sendForTranscription() {
            if (this._chunks.length === 0) return;
            this.loading = true;
            try {
                const blob = new Blob(this._chunks, { type: this._mediaRecorder.mimeType || "audio/webm" });
                const formData = new FormData();
                formData.append("audio", blob, "recording.webm");
                const resp = await fetch("/api/audio/stt", {
                    method: "POST",
                    body: formData,
                });
                if (!resp.ok) {
                    const d = await resp.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || `STT failed (${resp.status})`, "error");
                    this.loading = false;
                    return;
                }
                const data = await resp.json();
                const text = (data.text || "").trim();
                if (text) {
                    const ta = document.querySelector(".composer textarea");
                    if (ta) {
                        const prefix = ta.value && !ta.value.endsWith(" ") && !ta.value.endsWith("\n") ? " " : "";
                        ta.value += prefix + text;
                        ta.dispatchEvent(new Event("input"));
                        ta.focus();
                    }
                }
            } catch (e) {
                Alpine.store("toast").show(`STT error: ${e}`, "error");
            } finally {
                this.loading = false;
                this._chunks = [];
            }
        },
    });

    // ── Files: workspace explorer + editor ─────────────────────
    //
    // Holds tree state + open-file state for the "Files" view panel. The
    // CodeMirror instance itself is owned by the `filesPanel()` component in
    // the panel template (it needs $refs); this store owns the data + the
    // /api/files endpoints. The component calls `setEditorValue()` after
    // openFile and reads `pendingSaveContent()` on save so CM stays the
    // source of truth for what's typed while the store tracks dirty state.
    Alpine.store("files", {
        roots: [],
        selectedPath: "",
        content: "",
        originalContent: "",
        dirty: false,
        readOnly: false,
        readOnlyWhy: "",
        mtime: null,
        loading: false,
        error: "",
        expanded: {},
        // Inline prompt state for new-file / new-folder / rename. Each is a
        // small object the template renders as an input; null = no prompt.
        newPrompt: null,        // { isDir: false, parent: "<path>" }
        renameTarget: null,     // { from: "<path>" }
        confirmDelete: null,    // { path: "<path>", isDir: false }

        async load() {
            await this.refreshTree();
        },

        async refreshTree() {
            this.loading = true;
            this.error = "";
            try {
                const r = await fetch("/api/files/tree");
                if (r.status === 409) {
                    // No workspace — leave roots empty; the panel shows the
                    // empty state with an "attach folder" affordance.
                    this.roots = [];
                    return;
                }
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    this.error = d.detail || `tree failed (${r.status})`;
                    return;
                }
                const d = await r.json();
                this.roots = d.roots || [];
            } catch (e) {
                this.error = String(e);
            } finally {
                this.loading = false;
            }
        },

        async expand(path) {
            if (this.expanded[path]) {
                this.expanded[path] = false;
                this._collapseInTree(path);
                return;
            }
            this.expanded[path] = true;
            // Fetch one level of children for this dir (lazy expand).
            try {
                const r = await fetch(`/api/files/tree?path=${encodeURIComponent(path)}`);
                if (!r.ok) return;
                const d = await r.json();
                this._mergeChildren(path, d.entries || []);
            } catch (e) {
                console.error("files.expand", e);
            }
        },

        // Recursively clear the `children` of a collapsed dir inside the
        // cached tree so a re-expand re-fetches fresh state.
        _collapseInTree(path) {
            const walk = (nodes) => {
                for (const n of nodes || []) {
                    if (n.path === path) { n.children = null; return; }
                    if (n.children) walk(n.children);
                }
            };
            walk(this.roots);
        },

        _mergeChildren(path, entries) {
            const walk = (nodes) => {
                for (const n of nodes || []) {
                    if (n.path === path) { n.children = entries; return true; }
                    if (n.children && walk(n.children)) return true;
                }
                return false;
            };
            walk(this.roots);
        },

        async openFile(path) {
            this.selectedPath = path;
            this.loading = true;
            this.error = "";
            try {
                const r = await fetch(`/api/files/read?path=${encodeURIComponent(path)}`);
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    this.error = d.detail || `read failed (${r.status})`;
                    return;
                }
                const d = await r.json();
                this.content = d.content || "";
                this.originalContent = this.content;
                this.readOnly = !!d.readonly;
                this.readOnlyWhy = d.why || "";
                this.mtime = d.mtime ?? null;
                this.dirty = false;
                // Signal the component to push the new value into CodeMirror.
                this._contentVersion = (this._contentVersion || 0) + 1;
            } catch (e) {
                this.error = String(e);
            } finally {
                this.loading = false;
            }
        },

        closeFile() {
            this.selectedPath = "";
            this.content = "";
            this.originalContent = "";
            this.dirty = false;
            this.readOnly = false;
            this.readOnlyWhy = "";
            this.mtime = null;
            this._contentVersion = (this._contentVersion || 0) + 1;
        },

        // Called by the component on save — it passes CM's current value.
        async save(cmValue) {
            if (!this.selectedPath || this.readOnly) return;
            const path = this.selectedPath;
            try {
                const r = await fetch("/api/files/save", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        path,
                        content: cmValue,
                        expected_mtime: this.mtime,
                    }),
                });
                if (r.status === 409) {
                    Alpine.store("toast").show(
                        "File changed on disk — reload to see the new version.",
                        "warn", 6000,
                    );
                    return;
                }
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    Alpine.store("toast").show(d.detail || `save failed (${r.status})`, "error");
                    return;
                }
                const d = await r.json();
                this.originalContent = cmValue;
                this.content = cmValue;
                this.mtime = d.mtime ?? this.mtime;
                this.dirty = false;
                Alpine.store("toast").show("saved", "success", 2000);
            } catch (e) {
                Alpine.store("toast").show(String(e), "error");
            }
        },

        // New file / folder prompt. `parent` is the dir to create in
        // (defaults to the first root).
        startNew(isDir) {
            const parent = this._defaultParent();
            this.newPrompt = { isDir: !!isDir, parent, name: "" };
        },
        cancelNew() { this.newPrompt = null; },
        async confirmNew() {
            if (!this.newPrompt) return;
            const name = (this.newPrompt.name || "").trim();
            if (!name) { this.newPrompt = null; return; }
            const path = this.newPrompt.parent
                ? this.newPrompt.parent + "/" + name
                : name;
            const isDir = this.newPrompt.isDir;
            this.newPrompt = null;
            const r = await fetch("/api/files/create", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path, is_dir: isDir }),
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(d.detail || "create failed", "error");
                return;
            }
            await this._afterFsChange(this.newPrompt ? null : path);
            if (!isDir) await this.openFile(path);
        },

        startRename(path) {
            this.renameTarget = { from: path, to: path };
        },
        cancelRename() { this.renameTarget = null; },
        async confirmRename() {
            if (!this.renameTarget) return;
            const to = (this.renameTarget.to || "").trim();
            const from = this.renameTarget.from;
            this.renameTarget = null;
            if (!to || to === from) return;
            const r = await fetch("/api/files/rename", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ from, to }),
            });
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(d.detail || "rename failed", "error");
                return;
            }
            // If the open file was the one renamed, follow it to the new path.
            if (this.selectedPath === from) {
                this.selectedPath = to;
                this.originalContent = this.content;
            }
            await this._afterFsChange(to);
        },

        askDelete(path, isDir, ev) {
            this.confirmDelete = { path, isDir };
            Alpine.store("confirm").ask(
                isDir ? `Delete directory '${path}'?` : `Delete file '${path}'?`,
                ev, () => this.confirmDeleteGo(), { danger: true },
            );
        },
        async confirmDeleteGo() {
            const t = this.confirmDelete;
            this.confirmDelete = null;
            if (!t) return;
            const recursive = t.isDir;
            const r = await fetch(
                `/api/files?path=${encodeURIComponent(t.path)}` +
                (recursive ? "&recursive=true" : ""),
                { method: "DELETE" },
            );
            if (!r.ok) {
                const d = await r.json().catch(() => ({}));
                Alpine.store("toast").show(d.detail || "delete failed", "error");
                return;
            }
            if (this.selectedPath === t.path ||
                (this.selectedPath && this.selectedPath.startsWith(t.path + "/"))) {
                this.closeFile();
            }
            await this._afterFsChange();
        },

        _defaultParent() {
            if (this.selectedPath) {
                // If a dir is selected, create in it; if a file, in its dir.
                return this.selectedPath;
            }
            return this.roots[0] ? this.roots[0].path : "";
        },

        async _afterFsChange(focusPath) {
            // Refresh the tree, then try to re-expand the relevant dir so the
            // new/renamed entry is visible. Cheap: just refetch the top tree.
            await this.refreshTree();
        },
    });

    // ── History search ───────────────────────────────────────────
    Alpine.store("history", {
        query: "",
        role: "",
        tool_name: "",
        results: [],
        loading: false,
        hasMore: false,
        totalMatches: 0,
        loaded: false,
        searched: false,
        error: "",
        openSections: { results: true },

        toggleSection(name) {
            this.openSections[name] = !this.openSections[name];
        },

        async search() {
            const q = (this.query || "").trim();
            if (!q) { return; }
            this.loading = true;
            this.error = "";
            try {
                const params = new URLSearchParams({ query: q, max_results: 20 });
                if (this.role) { params.set("role", this.role); }
                if (this.tool_name) { params.set("tool_name", this.tool_name); }
                const r = await fetch(`/api/chat/history/search?${params}`);
                if (!r.ok) {
                    this.error = `Search failed (${r.status})`;
                    this.results = [];
                    this.loading = false;
                    return;
                }
                const data = await r.json();
                this.results = data.results || [];
                this.totalMatches = data.total_matches || 0;
                this.hasMore = !!data.has_more;
                this.loaded = true;
                this.searched = true;
            } catch (e) {
                this.error = `Search error: ${e}`;
                this.results = [];
            } finally {
                this.loading = false;
            }
        },

        clearResults() {
            this.results = [];
            this.totalMatches = 0;
            this.hasMore = false;
        },
    });

    // ── System Prompts editor ──────────────────────────────────────────
    Alpine.store("systemPrompts", {
        items: [],
        selected: null,        // currently-selected prompt name
        text: "",              // editor textarea content
        rawFile: null,         // raw file content (frontmatter + body)
        source: "",            // "file" | "hardcoded" | "override"
        path: null,            // file path on disk
        version: null,
        chars: 0,
        validation: [],
        loading: false,
        saving: false,
        error: "",
        dirty: false,
        openSections: { list: true, editor: true },

        toggleSection(name) {
            this.openSections[name] = !this.openSections[name];
        },

        async load() {
            this.loading = true;
            this.error = "";
            try {
                const r = await fetch("/api/system-prompts");
                if (!r.ok) { this.error = `Failed to load (${r.status})`; return; }
                const data = await r.json();
                this.items = data.items || [];
                // Auto-select first item if nothing selected
                if (!this.selected && this.items.length > 0) {
                    await this.select(this.items[0].name);
                }
            } catch (e) {
                this.error = `Load error: ${e}`;
            } finally {
                this.loading = false;
            }
        },

        async select(name) {
            this.selected = name;
            this.loading = true;
            this.error = "";
            this.dirty = false;
            try {
                const r = await fetch(`/api/system-prompts/${encodeURIComponent(name)}`);
                if (!r.ok) { this.error = `Failed to load prompt (${r.status})`; return; }
                const data = await r.json();
                this.text = data.text || "";
                this.rawFile = data.raw_file || null;
                this.source = data.source || "";
                this.path = data.path || null;
                this.version = data.version ?? null;
                this.chars = data.chars || 0;
                this.validation = data.validation || [];
            } catch (e) {
                this.error = `Select error: ${e}`;
            } finally {
                this.loading = false;
            }
        },

        markDirty() {
            this.dirty = true;
            this.chars = (this.text || "").length;
        },

        async save() {
            if (!this.selected) return;
            this.saving = true;
            this.error = "";
            try {
                const r = await fetch(`/api/system-prompts/${encodeURIComponent(this.selected)}`, {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ text: this.text }),
                });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    this.error = d.detail || `Save failed (${r.status})`;
                    return;
                }
                const data = await r.json();
                this.validation = data.validation || [];
                this.path = data.path || this.path;
                this.dirty = false;
                // Refresh the list to pick up updated source/version
                await this.load();
                // Re-select to refresh metadata
                await this.select(this.selected);
            } catch (e) {
                this.error = `Save error: ${e}`;
            } finally {
                this.saving = false;
            }
        },

        async reload() {
            this.error = "";
            try {
                await fetch("/api/system-prompts/reload", { method: "POST" });
                if (this.selected) { await this.select(this.selected); }
            } catch (e) {
                this.error = `Reload error: ${e}`;
            }
        },

        async init(name) {
            this.error = "";
            try {
                const body = { force: false };
                if (name) { body.names = [name]; }
                const r = await fetch("/api/system-prompts/init", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    this.error = d.detail || `Init failed (${r.status})`;
                    return;
                }
                const data = await r.json();
                // Refresh list and re-select
                await this.load();
                if (this.selected) { await this.select(this.selected); }
            } catch (e) {
                this.error = `Init error: ${e}`;
            }
        },

        async reset() {
            if (!this.selected) return;
            this.error = "";
            try {
                const r = await fetch(`/api/system-prompts/${encodeURIComponent(this.selected)}/reset`, {
                    method: "POST",
                });
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    this.error = d.detail || `Reset failed (${r.status})`;
                    return;
                }
                await this.load();
                if (this.selected) { await this.select(this.selected); }
            } catch (e) {
                this.error = `Reset error: ${e}`;
            }
        },

        sourceLabel() {
            if (this.source === "override") return "runtime override";
            if (this.source === "file") return "file override";
            if (this.source === "hardcoded") return "hardcoded fallback";
            return this.source || "—";
        },

        hasValidationIssues() {
            return this.validation && this.validation.length > 0;
        },
    });
});

function escapeHtml(s) {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

// DOMPurify allowlist for model-authored markdown (spec §4.3, §9). It keeps
// what marked emits today — headings, lists, tables, links, images, inline
// SVG — and drops scripts, event handlers and javascript: URLs. MathJax runs
// AFTER sanitising (typesetMath on the rendered node), so its SVG output is
// never filtered.
const MUCLI_PURIFY_CONFIG = Object.freeze({
    USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "iframe", "object", "embed"],
    FORBID_ATTR: ["style"],
    ALLOW_DATA_ATTR: false,
});

function sanitizeHtml(html) {
    if (typeof DOMPurify === "undefined" || typeof DOMPurify.sanitize !== "function") {
        // Never hand unsanitised model output to x-html.
        return null;
    }
    return DOMPurify.sanitize(String(html || ""), MUCLI_PURIFY_CONFIG);
}

// Wrap each fenced block in the Wash code component (G§9.12): a header row
// with the language and a copy button. Runs on SANITISED markup and only
// inserts our own static markup around it.
function wrapCodeBlocks(html) {
    return html.replace(/<pre><code([^>]*)>/g, (match, attrs) => {
        const lang = (/class="[^"]*language-([\w+#.-]+)/.exec(attrs) || [])[1] || "";
        const label = lang ? escapeHtml(lang) : "code";
        return `<div class="w-code" data-lang="${escapeHtml(lang)}"><div class="w-code__head"><span class="w-code__lang">${label}</span>`
            + '<button class="w-code__copy code-copy-btn" type="button" title="Copy code" aria-label="Copy code"><svg class="w-icon" data-size="sm" aria-hidden="true" focusable="false"><use href="/static/icons/wash.svg#i-copy"></use></svg><span class="w-code__copy-label">Copy</span></button></div>'
            + `<pre class="code-block w-code__pre"><code${attrs}>`;
    }).replace(/<\/code><\/pre>/g, "</code></pre></div>");
}

function renderMarkdown(text) {
    if (typeof marked === "undefined") return escapeHtml(text);
    try {
        const raw = marked.parse(String(text || ""), { breaks: true, gfm: true });
        const clean = sanitizeHtml(raw);
        if (clean === null) return escapeHtml(text);
        // x-html content is not compiled by Alpine, so a delegated listener
        // handles the copy controls after each re-render.
        const wrapped = wrapCodeBlocks(clean);
        // [^n] research citations become links to the source sheet (digits only, so
        // nothing unsanitised is introduced after sanitizeHtml).
        return window.MuModeModels ? window.MuModeModels.research.linkFootnotes(wrapped) : wrapped;
    } catch {
        return escapeHtml(text);
    }
}

async function copyToClipboard(text) {
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.style.cssText = "position:fixed;opacity:0";
            document.body.appendChild(textarea);
            textarea.select();
            document.execCommand("copy");
            textarea.remove();
        }
        return true;
    } catch (_) {
        return false;
    }
}

// Research footnotes in the conversation open the source sheet; hovering previews the quote.
document.addEventListener("click", (event) => {
    const cite = event.target.closest("a.mode-cite");
    if (!cite) return;
    event.preventDefault();
    Alpine.store("research").openCitation(cite.dataset.cite, event);
});
document.addEventListener("mouseover", (event) => {
    const cite = event.target.closest && event.target.closest("a.mode-cite");
    if (!cite || cite.title) return;
    const preview = Alpine.store("research").citationPreview(cite.dataset.cite);
    if (preview) cite.title = preview;
});

document.addEventListener("click", async (event) => {
    const button = event.target.closest(".code-copy-btn");
    if (!button) return;
    const block = button.closest(".w-code") || button.parentElement;
    const code = block && block.querySelector("code");
    if (!code || !(await copyToClipboard(code.textContent || ""))) return;
    const label = button.querySelector(".w-code__copy-label");
    button.classList.add("copied");
    button.setAttribute("data-copied", "");
    button.title = "Copied";
    if (label) label.textContent = "✓ Copied";
    setTimeout(() => {
        button.classList.remove("copied");
        button.removeAttribute("data-copied");
        button.title = "Copy code";
        if (label) label.textContent = "Copy";
    }, 1500);
});

// Alias for clarity inside the modal — same rendering, just named so
// the call site reads intent ("block markdown for the title/desc").
function renderMarkdownBlock(text) { return renderMarkdown(text); }

// Inline-only render: no <p> wrapper, no block elements. Used for
// option labels where backtick `code` should render but we don't want
// paragraph layout.
function typedText(text) {
    return String(text || "").split("\n\n<attached-notes>\n")[0];
}

function renderMarkdownInline(text) {
    if (typeof marked === "undefined") return escapeHtml(text);
    try {
        const clean = sanitizeHtml(marked.parseInline(String(text || ""), { gfm: true }));
        return clean === null ? escapeHtml(text) : clean;
    } catch {
        return escapeHtml(text);
    }
}

function highlightAll() {
    if (typeof hljs === "undefined") return;
    document.querySelectorAll("pre code").forEach((el) => {
        if (!el.dataset.highlighted) {
            try {
                hljs.highlightElement(el);
                el.dataset.highlighted = "1";
            } catch {}
        }
    });
}

function highlightInScope(selector) {
    if (typeof hljs === "undefined") return;
    document.querySelectorAll(`${selector} pre code`).forEach((el) => {
        if (!el.dataset.highlighted) {
            try {
                hljs.highlightElement(el);
                el.dataset.highlighted = "1";
            } catch {}
        }
    });
}

function enhanceHistoryRoots(roots) {
    const safeRoots = Array.from(roots || []).filter(Boolean);
    if (!safeRoots.length) return Promise.resolve();

    if (typeof hljs !== "undefined") {
        const codeNodes = new Set();
        for (const root of safeRoots) {
            root.querySelectorAll("pre code").forEach(node => codeNodes.add(node));
        }
        for (const node of codeNodes) {
            if (node.dataset.highlighted) continue;
            try {
                hljs.highlightElement(node);
                node.dataset.highlighted = "1";
            } catch {}
        }
    }

    const mathNodes = new Set();
    for (const root of safeRoots) {
        if (root.matches(".msg.assistant .body")) mathNodes.add(root);
        root.querySelectorAll(".msg.assistant .body").forEach(node => mathNodes.add(node));
    }
    return typesetMath(Array.from(mathNodes));
}

function enhanceRenderedTurns(turnIds) {
    const ids = new Set(Array.from(turnIds || [], value => String(value)));
    if (!ids.size) return Promise.resolve();
    const roots = Array.from(
        document.querySelectorAll(".chat-history .turn-wrap[data-turn-id]"),
    ).filter(node => ids.has(String(node.dataset.turnId || "")));
    return enhanceHistoryRoots(roots);
}

function enhanceHistoryRange(startIndex, endIndex) {
    const start = Number(startIndex);
    const end = Number(endIndex);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        return Promise.resolve();
    }
    const roots = Array.from(
        document.querySelectorAll(".chat-history .turn-wrap[data-history-index]"),
    ).filter(node => {
        const index = Number(node.dataset.historyIndex);
        return Number.isInteger(index) && index >= start && index < end;
    });
    return enhanceHistoryRoots(roots);
}

// --- MathJax math typesetting ---------------------------------------------
// MathJax is loaded (vendored) in base.html with startup.typeset=false, so
// the only place math gets typeset is where we ask it to. We scope each
// call to a subtree (the freshly-rendered assistant turn, the modal, the
// reloaded history) rather than re-scanning the whole document — that
// keeps streaming responsive and avoids re-typesetting stable turns.
//
// `skipHtmlTags:['pre','code',...]` in the MathJax config keeps `$` inside
// code blocks from being mistaken for math delimiters, so this is safe to
// run over a turn that mixes prose math and fenced code.
let _mathjaxBusy = Promise.resolve();
function typesetMath(elements) {
    const mj = window.MathJax;
    if (!mj || typeof mj.typesetPromise !== "function") return Promise.resolve();
    if (!elements || !elements.length) return Promise.resolve();
    // Serialize calls so a streaming delta doesn't kick off overlapping
    // typesets on the same node (MathJax chokes if a node is mid-typeset
    // when another typeset starts on it).
    _mathjaxBusy = _mathjaxBusy.then(() => {
        const connected = elements.filter(element => element.isConnected);
        if (connected.length) return mj.typesetPromise(connected);
    }).catch(e => {
        // A rejected typeset must not poison the queue for every later turn.
        console.warn("typesetMath", e);
    });
    return _mathjaxBusy;
}
// Convenience: typeset everything inside a selector. Used after a full
// history reload or modal mount where we don't have a node ref handy.
function typesetMathInScope(selector) {
    if (typeof window.MathJax === "undefined") return;
    const nodes = document.querySelectorAll(selector);
    if (nodes.length) typesetMath(Array.from(nodes));
}

// A cheap fingerprint of a fetched history window (FNV-1a over its JSON):
// equal fingerprints mean the server sent exactly what is already rendered.
function historySignature(data) {
    let text;
    try {
        text = JSON.stringify([data.start_index ?? 0, data.window_end ?? 0, data.total_turns ?? 0, data.turns || []]);
    } catch (e) { return null; }
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `${text.length}:${hash >>> 0}`;
}

function bootSSE() {
    let hasConnectedBefore = false;
    // The last event id this tab received and the session its stream filters on. A reconnect
    // to the same session resumes from it (?last_event_id=): the server replays what was
    // missed, or its hello says the replay was partial.
    let lastEventId = null;
    let streamSession;
    let source = null;
    let reconnectTimer = null;
    let pingTimer = null;
    // Round-16 F22: exponential backoff with jitter for SSE reconnects.
    // The fixed 2s retry made every open browser reconnect in synchrony
    // after an outage and stampede the server with reconciliation fetches.
    let reconnectAttempt = 0;
    let stabilityTimer = null;
    // Round-48 F5: set while connect() deliberately replaces the stream
    // (focus change) so onerror doesn't schedule a retry loop.
    let reconnectIntentional = false;
    // Set when the stream is replaced because focus moved to another session.
    // That open is not a recovery from an outage: the switch itself loads the
    // session, so the full resync below must not run a second time.
    let refocusPending = false;
    const RECONNECT_BASE_MS = 1000;
    const RECONNECT_MAX_MS = 30000;
    // Round-17 F27: the ladder resets only after the connection has STAYED
    // open for this long — a proxy that completes the handshake then drops
    // the stream would otherwise keep resetting to base forever.
    const RECONNECT_STABLE_MS = 10000;

    // Round-48 F5: focus-driven SSE reconnection. The stream is
    // server-filtered to the focused session (r47 F3) — switching focus
    // must replace the stream with the new filter. Deliberate close: the
    // backoff ladder is NOT advanced (the onerror retry path treats an
    // intentional close as a failure otherwise).
    function reconnectWithFocus() {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        reconnectIntentional = true;
        refocusPending = true;
        try {
            connect();
        } finally {
            reconnectIntentional = false;
        }
        reconnectAttempt = 0;
    }
    window.__muReconnectWithFocus = reconnectWithFocus;

    // The stream follows MuLive's rule (mu_live.js) so hidden pages don't hold scarce
    // connections: off the chat page (Environments loads this runtime too) it is open only while
    // the view is on screen; the chat page keeps it while another destination is shown in the
    // same tab (session status keeps updating) and releases it only when the whole tab is in the
    // background. Either way it reconnects and resyncs when shown again.
    const gated = !!window.MuLive;
    const chatPage = location.pathname === "/";
    const shown = () => (chatPage ? window.MuLive.tabVisible() : window.MuLive.visible());
    function release() {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        if (pingTimer) { clearTimeout(pingTimer); pingTimer = null; }
        if (stabilityTimer) { clearTimeout(stabilityTimer); stabilityTimer = null; }
        if (source) { try { source.close(); } catch {} source = null; }
    }
    if (gated) {
        window.MuLive.track("/api/events", () => (source ? ["connecting", "open", "closed"][source.readyState] : "released"));
        let hideTimer = null;
        window.MuLive.onChange(visible => {
            if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
            if (visible) { if (!source) { reconnectAttempt = 0; connect(); } }
            else hideTimer = setTimeout(release, 30000);
        }, { tabOnly: chatPage });
    }

    function connect() {
        if (gated && !shown()) return;     // reopened when shown (above)
        if (source) { try { source.close(); } catch {} source = null; }
        // Connection-alive watchdog. The server only emits a `ping` event
        // when its event queue goes idle for 15s — during a busy agent run
        // (constant tool calls / deltas) it NEVER pings. So the watchdog
        // must be reset on ANY server activity (message OR ping), not just
        // ping, or a long busy turn falsely trips "reconnecting…" every 45s.
        function bumpWatchdog() {
            if (pingTimer) clearTimeout(pingTimer);
            pingTimer = setTimeout(() => {
                // No activity at all in 45s — connection is actually dead.
                if (source) source.dispatchEvent(new Event("error"));
            }, 45000);
        }
        // Round-47 F3: when a tab is focused on one session, ask the bus to
        // filter server-side — the tab no longer parses/routes every other
        // session's events (at scale, background loops would tax every tab).
        const focused = Alpine.store("chat").currentName;
        if (focused !== streamSession) { lastEventId = null; streamSession = focused; }
        const cursor = hasConnectedBefore ? lastEventId : null;
        const params = new URLSearchParams();
        if (focused) params.set("session", focused);
        if (cursor) params.set("last_event_id", cursor);
        const query = params.toString();
        source = new EventSource("/api/events" + (query ? "?" + query : ""));
        source.onopen = () => {
            const chat = Alpine.store("chat");
            chat.connected = true;
            chat.lastOpenAt = Date.now();
            // Round-16 F22 / Round-17 F27: reset the backoff ladder only
            // after the connection STAYS open for RECONNECT_STABLE_MS —
            // a flapping proxy that handshakes then drops must not keep
            // resetting the ladder to base. onerror cancels the pending
            // reset.
            if (stabilityTimer) clearTimeout(stabilityTimer);
            stabilityTimer = setTimeout(() => {
                stabilityTimer = null;
                reconnectAttempt = 0;
            }, RECONNECT_STABLE_MS);
            bumpWatchdog();
            // Pending questions survive reloads and outages (they never time out).
            Alpine.store("prompts").resync();
            // On reconnect (not initial boot), re-sync state in case we
            // missed events while the connection was down.
            const refocus = refocusPending;
            refocusPending = false;
            if (hasConnectedBefore && refocus) {
                // The switch already started this session's history load. Only
                // when that load finished before the stream opened could an
                // event have fallen in between; then load once more.
                const slot = chat._slot(chat.currentName);
                if (!slot.historyLoading) chat.loadHistory();
            } else if (hasConnectedBefore) {
                // Resumed with a cursor: the replay fills the gap, and hello says if it can't.
                // Without one, reload now, even mid-turn.
                if (!cursor) chat.resyncLive(chat.currentName);
                Alpine.store("sessions").load();
                refreshActivePanel();
            }
            hasConnectedBefore = true;
        };
        source.onmessage = (ev) => {
            // Any message means the connection is alive — push the
            // watchdog out, even before we try to parse the payload.
            bumpWatchdog();
            if (ev.lastEventId) lastEventId = ev.lastEventId;
            let data;
            try { data = JSON.parse(ev.data); } catch { return; }
            if (data && data.kind === "hello") {
                const chat = Alpine.store("chat");
                chat.syncServerBusy(data.busy);
                // The server could not replay every missed event: reload from history.
                if (data.resume === "partial") chat.resyncLive(chat.currentName);
                return;
            }
            // Events for this tab were dropped on the server (slow stream): reload from history.
            if (data && data.kind === "resync") {
                Alpine.store("chat").resyncLive(Alpine.store("chat").currentName);
                return;
            }
            // Orchestration wants the operator: refresh the sidebar badge (wash_shell.js).
            if (data && data.kind === "orchestration_attention") document.dispatchEvent(new CustomEvent("mucli:orch-attention"));
            routeEvent(data);
        };
        source.addEventListener("ping", bumpWatchdog);
        source.onerror = () => {
            const chat = Alpine.store("chat");
            chat.connected = false;
            // Close the dead source and schedule a fresh connection.
            // EventSource auto-retries, but it can silently give up
            // after repeated failures or if the server returns a
            // non-retryable HTTP status. Taking control ourselves
            // guarantees recovery.
            try { source.close(); } catch {}
            source = null;
            if (pingTimer) { clearTimeout(pingTimer); pingTimer = null; }
            // Round-17 F27: an error before the stability window elapsed
            // cancels the pending ladder reset — flapping connections
            // keep climbing the backoff instead of resetting to base.
            if (stabilityTimer) { clearTimeout(stabilityTimer); stabilityTimer = null; }
            if (reconnectTimer) clearTimeout(reconnectTimer);
            // Round-16 F22: exponential backoff + jitter, capped, so a
            // server outage doesn't synchronize every open browser into a
            // reconnect stampede. Reset to base on stable open (onopen).
            reconnectAttempt = Math.min(reconnectAttempt + 1, 8);
            const backoffMs = Math.min(
                RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt - 1),
                RECONNECT_MAX_MS
            );
            const jitteredMs = Math.round(
                backoffMs * (0.5 + Math.random() * 0.5)
            );
            reconnectTimer = setTimeout(connect, jitteredMs);
        };
    }
    connect();
}

// Refresh the panel store for whichever mode is currently active.
// Called after turn_complete / session_updated so the side-panel
// reflects state the agent just changed. Quiet no-op when the active
// mode has no panel store.
function refreshActivePanel() {
    const mode = Alpine.store("mode");
    if (!mode || !mode.panelModes) return;
    for (const name of new Set([mode.active, mode.realMode])) {
        if (!mode.panelModes.includes(name)) continue;
        const store = Alpine.store(name);
        if (store && typeof store.load === "function") store.load();
    }
}

function routeEvent(ev) {
    const chat = Alpine.store("chat");
    const prompts = Alpine.store("prompts");
    const tokens = Alpine.store("tokens");
    // Every event carries `session_name` (stamped by WebUI._publish on
    // the server). Route into the matching per-session slot so events
    // from a background session don't clobber the focused one.
    const name = ev.session_name || null;
    const slot = chat._slot(name);
    const isFocused = !name || name === chat.currentName;
    switch (ev.kind) {
        case "user_message": break;  // optimistic local turn; history refresh reconciles other clients
        case "interim_queued":
            chat._addQueued(slot, ev.item);
            break;
        case "interim_delivered":
            chat._interimDelivered(name, ev.items);
            break;
        case "interim_cancelled":
            slot.queued = slot.queued.filter(q => q.id !== ev.id);
            break;
        case "turn_started":
            // A follow-up turn for interim messages: they are already in the transcript.
            if (ev.interim_ids && ev.interim_ids.length) {
                slot.busy = true;
                slot.busySince = Date.now();
                chat._ensureBusyTrace(slot);
                break;
            }
            // A turn this tab did not send (another tab, or the loop panel's
            // Start / Resume): show the message and the working state.
            if (!slot.busy) {
                chat.addUser(String(ev.text || ""), name, ev.attachments || []);
                slot.busy = true;
                slot.busySince = Date.now();
                chat._ensureBusyTrace(slot);
            }
            break;
        case "attachment_created":
        case "attachment_deleted":
            if (isFocused) Alpine.store("attachments").load(name);
            break;
        case "context_snapshot": {
            // Live Context Observatory push from the pre_provider_call hook —
            // one per iteration. The top-bar meter takes the summary numbers
            // for the focused session; the full grid only renders when the
            // Memory view is the active panel, so other views pay nothing.
            if (isFocused) Alpine.store("context").apply(ev);
            const mode = Alpine.store("mode");
            if (isFocused && mode && mode.active === "memory") {
                Alpine.store("memory").applySnapshot(ev);
            }
            break;
        }
        case "sandbox_grant": {
            // A grant was requested, decided or ended (mu/sandbox/grants.py).
            window.dispatchEvent(new CustomEvent("mu:sandbox-grant", { detail: data }));
            break;
        }
        case "window_share": {
            // A share started or ended, or the agent wants a capture (window_share.js).
            window.dispatchEvent(new CustomEvent("mu:window-share", { detail: data }));
            break;
        }
        case "sandbox_health": {
            // Host-wide: the sandbox health snapshot changed (re-run or startup probe).
            window.dispatchEvent(new CustomEvent("mu:sandbox-health", { detail: data }));
            break;
        }
        case "job_attention": {
            // Session-agnostic push from the job controller: a job entered
            // or left a human-attention state. Update the badge and toast
            // newly-blocked jobs so the user learns without opening /work.
            const chat = Alpine.store("chat");
            chat.jobAttentionCount = Number(ev.count || 0);
            const entered = Array.isArray(ev.entered) ? ev.entered : [];
            for (const job of entered.slice(0, 3)) {
                const why = job.attention_reason ? ` (${String(job.attention_reason).replace(/_/g, " ")})` : "";
                Alpine.store("toast").show(`Job needs you${why}: ${job.title || job.id}`, "info", 8000);
            }
            if (entered.length > 3) {
                Alpine.store("toast").show(`${entered.length - 3} more job(s) need you`, "info", 8000);
            }
            break;
        }
        case "memory_updated": {
            const mode = Alpine.store("mode");
            if (isFocused && mode && mode.active === "memory") {
                Alpine.store("memory").loadDurable();
            }
            break;
        }
        case "thread_message":
        case "thread_status":
        case "thread_claim":
        case "thread_claim_released":
        case "thread_claim_handoff":
        case "thread_conflict":
        case "thread_created":
            // The new thread lists under its parent session in the sidebar.
            Alpine.store("sessions").load();
            Alpine.store("threads").load();
            break;
        case "thread_claim_override":
        case "thread_wake_started":
        case "thread_wake_finished":
            Alpine.store("threads").load();
            break;
        case "orch_continuation_started":
            // A run this orchestration chat proposed finished; the server resumes the chat.
            slot.busy = true;
            slot.busySince = Date.now();
            break;
        case "orch_continuation_finished":
            slot.busy = false;
            chat.finishTurn(name);
            chat.loadHistory(name, { force: true });
            if (isFocused) refreshActivePanel();
            break;
        case "plan_mode_changed":
            if (isFocused) Alpine.store("planMode").apply(ev.plan_mode);
            break;
        case "mode_changed": {
            if (isFocused) {
                const mode = Alpine.store("mode");
                mode.realMode = ev.mode || "default";
                mode.active = mode.realMode;
                mode.sessionType = ev.session_type || mode.sessionType;
                mode.load();
            }
            break;
        }
        case "assistant_start": chat.startAssistant(ev.turn_id, name); break;
        case "assistant_delta": chat.appendDelta(ev.turn_id, ev.text || "", name); break;
        case "external_write_lost":
            // Round-48 F9: an external surface's write was overwritten by a
            // local save before the watcher could adopt it. Surface the
            // conflict visibly — silent edit loss was the r48 finding.
            try {
                const chatStore = Alpine.store("chat");
                chatStore.pushInfo(`⚠ External edit to ${ev.name || "session"} (rev ${ev.lost_revision}) was overwritten before it could be loaded — reload the session to reconcile.`);
            } catch (e) { console.warn("external_write_lost notify failed", e); }
            break;
        case "assistant_end":
            chat.endAssistant(ev.turn_id, name);
            if (slot.resyncAfterStream) {
                slot.resyncAfterStream = false;
                chat.resyncLive(name);
            }
            // Keep busy=true until turn_complete (more tool calls may follow).
            break;
        case "tool_call": chat.addToolCall(ev.tool_name, ev.tool_args, name); break;
        case "subagent_start":
            chat.upsertSubagent(name, {
                task_id: ev.task_id, task: ev.task || "", depth: ev.depth || 1,
                title: ev.title || "",
                model: ev.model || "", status: "running",
                specialist_key: ev.specialist_key || "",
                iter: ev.iter, max_iter: ev.max_iter,
                batch_id: ev.batch_id || "",
            });
            break;
        case "subagent_progress":
            // Merge live fields onto the matching agent row.
            chat.upsertSubagent(name, {
                task_id: ev.task_id,
                task: ev.task,
                title: ev.title,
                depth: ev.depth,
                model: ev.model,
                specialist_key: ev.specialist_key,
                tool_count: ev.tool_count,
                last_tool: ev.last_tool,
                status: ev.status,
                stuck: ev.stuck,
                stall: ev.stall,
                repeat_count: ev.repeat_count,
                elapsed: ev.elapsed,
                context_pct: ev.context_pct,
                iter: ev.iter,
                max_iter: ev.max_iter,
                tokens_in: ev.tokens_in,
                action: ev.action,
                batch_id: ev.batch_id || "",
            });
            break;
        case "subagent_end":
            chat.upsertSubagent(name, {
                task_id: ev.task_id,
                task: ev.task,
                title: ev.title,
                depth: ev.depth,
                model: ev.model,
                specialist_key: ev.specialist_key,
                status: ev.status || "done",
                summary: ev.summary || "",
                kill_reason: ev.kill_reason || null,
                error: ev.error || null,
                elapsed: ev.elapsed,
                tokens_in: ev.tokens && ev.tokens.in ? ev.tokens.in : undefined,
                batch_id: ev.batch_id || "",
                artifact: ev.artifact || null,
            });
            chat.finishSubagents(name);
            break;
        case "subagent_snapshot":
            // Authoritative reconciliation from the registry each parent iter.
            chat.replaceSubagentSnapshot(name, ev.children || [], ev.batch_id || "");
            break;
        case "thinking_delta": chat.addThinking(ev.text || "", name); break;
        case "tool_result":
            chat.addToolResult(ev.tool_name || "", ev.text || "", name);
            break;
        case "tool_result_cache":
            chat.setLastToolResultCache(ev.tool_name || "", ev.cache_key || "", name);
            break;
        case "artifact_created":
            Alpine.store("artifacts").add(ev.artifact, name);
            chat.addVisualization(ev.artifact, name);
            break;
        case "info": chat.addInfo(ev.text || "", null, name); break;
        case "error":
            chat.addError(ev.text || "", name);
            slot.busy = false;
            chat.finishTurn(name);
            Alpine.store("sessions").recordOutcome(name, "error", ev.text || "");
            break;
        case "status_start": break;  // spinner status; trace dots cover it
        case "status_end": break;
        case "prompt":
            // Prompts are session-scoped; the queue carries name so the
            // inline card only renders in its own session's chat.
            prompts.push({ id: ev.id, prompt: ev.prompt, session_name: name });
            break;
        case "prompt_resolved":
            // Answered — here, in another tab, on the phone or in the terminal: drop its card.
            prompts._remove(ev.id);
            // Server-side YOLO auto-approvals carry the additive `auto: true`
            // flag (mu/gui/web_ui.py notify_auto_approved). Prompts a person
            // answered are recorded by the card itself on submit.
            if (ev.auto) {
                chat.addPromptResolved({
                    shape: "tool_approval",
                    title: "approve tool call",
                    answer: "approved",
                    toolName: ev.tool_name || "",
                    target: ev.target || "",
                    auto: true,
                    cancelled: false,
                }, name);
            }
            break;
        case "prompt_cancelled":
            // Stop, another tab, the phone or the server ended this question: its card goes,
            // so a stale card never locks the composer or sits beside the next question.
            prompts._remove(ev.id);
            break;
        case "turn_complete":
            // A terminal error is carried on turn_complete as well as the
            // immediate error event so reconnecting clients cannot remain
            // stuck in a busy state or lose the failure detail.
            if (ev.result && ev.result.status === "error" && ev.result.error) {
                const previousError = chat._lastByRole(slot, "error");
                if (!previousError || previousError.text !== String(ev.result.error)) {
                    chat.addError(String(ev.result.error), name);
                }
            }
            // Tokens are global (current session's totals) — only update
            // the meter when the focused session is the one that completed.
            if (isFocused && ev.result && ev.result.tokens) {
                Object.assign(tokens, ev.result.tokens);
            }
            if (ev.result && ev.result.turn_stats) {
                const prompt = chat._lastByRole(slot, "user");
                if (prompt) prompt.stats = ev.result.turn_stats;
            }
            slot.busy = false;
            chat.finishTurn(name);
            Alpine.store("sessions").recordOutcome(name, (ev.result && ev.result.status) || "completed",
                                                   (ev.result && ev.result.error) || "");
            if (ev.result && ev.result.status === "interrupted") {
                chat.addInfo(
                    "Execution paused. Type `/continue` to resume, or enter a new prompt.",
                    null, name
                );
            }
            // Refresh the active panel store so kanban/curriculum/etc.
            // reflect whatever the just-finished turn changed.
            if (isFocused) {
                refreshActivePanel();
                Alpine.store("workPlan").load();
            }
            break;
        case "turn_receipt":
            // Default mode's turn receipt (mode_stores.js): a quiet row under the
            // turn's last assistant message.
            if (window.MuModeReceipts) window.MuModeReceipts.attach(chat, slot, ev.receipt || {}, ev.line || "");
            break;
        case "history_refresh":
            chat.loadHistory(name, { force: true });
            if (isFocused) {
                Alpine.store("artifacts").load(name, true);
                refreshActivePanel();
            }
            break;
        case "command_started":
            chat.addCommandStarted(String(ev.text || ""), name);
            break;
        case "command_result":
            // A command never touches the turn state: an agent turn running
            // alongside it keeps going.
            chat.addCommandResult(ev.result, name, String(ev.text || ""));
            Alpine.store("cmdComplete").invalidateCache();
            // Slash commands like /feature new mutate the session's
            // panel state without triggering a model turn, so the
            // turn_complete hook never fires. Refresh here too.
            if (isFocused) {
                if (ev.result && ev.result.data && ev.result.data.current_mode) {
                    // `/mode <name>` mutates the session directly rather than
                    // passing through POST /api/modes, so it has no separate
                    // mode_changed event. Reload the execution boundary and
                    // the matching Mode OS workspace immediately.
                    Alpine.store("mode").load();
                Alpine.store("workPlan").load();
                }
                refreshActivePanel();
                Alpine.store("yolo").load();
                if (ev.result && ev.result.data && typeof ev.result.data.plan_mode === "boolean") {
                    Alpine.store("planMode").apply(ev.result.data.plan_mode);
                } else {
                    Alpine.store("planMode").load();
                }
                Alpine.store("effort").load();
                Alpine.store("skills").load();
            }
            break;
        case "diff":
            // Rendered through the shared Wash diff (static/js/wash/diff.js);
            // approval cards look the latest diff up by filename.
            chat.addDiff(ev.filename, ev.original, ev.new, name);
            break;
        case "session_updated":
            slot.externalActive = true;
            // The server only reloads its in-memory copy when the session
            // ISN'T busy (watcher defers mid-turn). When it deferred
            // (reloaded=false), we must not reload either — doing so would
            // wipe an in-flight assistant turn that isn't saved yet.
            // loadHistory() also guards this (defers when slot.busy), but
            // skip the fetch entirely and say so in the banner.
            if (ev.reloaded === false) {
                chat.addInfo(
                    "↻ another mucli process updated this session — " +
                    "history will refresh when the current turn finishes",
                    { standalone: true }, name
                );
            } else {
                chat.addInfo(
                    "↻ another mucli process updated this session — reloading history",
                    { standalone: true }, name
                );
                chat.loadHistory(name);
            }
            if (isFocused) refreshActivePanel();
            break;
    }
}

// ---------- json rendering helper -----------------------------------------
//
// Tool args and tool results often arrive as nested objects or JSON-encoded
// strings. Always emit a multi-line pretty-print + highlight.js classes
// so users can read the structure instead of squinting at a stringified blob.

function renderJSON(val) {
    if (val === undefined || val === null) return null;

    let pretty;
    if (typeof val === "string") {
        const trimmed = val.trim();
        // If the string itself parses as JSON, reformat it pretty.
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
                pretty = JSON.stringify(JSON.parse(trimmed), null, 2);
            } catch {
                pretty = val;
            }
        } else {
            pretty = val;
        }
    } else {
        try { pretty = JSON.stringify(val, null, 2); }
        catch { pretty = String(val); }
    }

    // Try highlight.js for json; if anything fails fall back to plain text.
    if (typeof hljs !== "undefined") {
        try {
            return hljs.highlight(pretty, {
                language: "json",
                ignoreIllegals: true,
            }).value;
        } catch {}
    }
    return escapeHtml(pretty);
}

function summarizeTrace(t, _tick) {
    // `_tick` ($store.chat.clock) is read by the template binding so Alpine
    // re-evaluates this expression every 500ms while the focused slot is
    // busy — that's what makes the running elapsed counter actually tick.
    // Without it, the elapsed only updates when a trace event is pushed.
    if (!t || !t.events) return "trace";
    const counts = {};
    for (const ev of t.events) counts[ev.kind] = (counts[ev.kind] || 0) + 1;
    const parts = [];
    if (counts.tool_call) parts.push(`${counts.tool_call} tool${counts.tool_call > 1 ? "s" : ""}`);
    if (counts.tool_result) parts.push(`${counts.tool_result} result${counts.tool_result > 1 ? "s" : ""}`);
    if (counts.thinking) parts.push(`${counts.thinking} think`);
    if (counts.info) parts.push(`${counts.info} note${counts.info > 1 ? "s" : ""}`);
    const label = parts.join(" · ") || (t.running ? "thinking" : "trace");
    const dur = t.elapsed
        ? `${t.elapsed}s`
        : (t.running
            ? `${((Date.now() - t.startedAt) / 1000).toFixed(1)}s`
            : null);
    return dur ? `${label} · ${dur}` : label;
}

// The activity row's overview: "Worked for 2m 4s · 14 steps · 38.2k tokens · $0.42".
// Finished turns use the server's stats; a running turn counts from its first trace.
function formatSeconds(seconds) {
    if (!(seconds > 0)) return "";
    if (seconds < 10) return `${seconds.toFixed(1)}s`;
    if (seconds < 60) return `${Math.round(seconds)}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
function formatTokenCount(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
}
function formatUsd(v) {
    v = Number(v) || 0;
    return v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(v >= 0.01 ? 3 : 4)}`;
}
// Streaming text: escaped plain text with `inline code` as chips. Linear, so it stays cheap on
// every flush; the full markdown render still happens once at assistant_end.
function renderLiveText(text) {
    return String(text || "").split(/(`[^`\n]+`)/).map(part => (
        part.length > 2 && part.startsWith("`") && part.endsWith("`")
            ? `<code>${escapeHtml(part.slice(1, -1))}</code>`
            : escapeHtml(part)
    )).join("");
}
function summarizeCollapse(t, _tick) {
    const children = (t && t.childTurns) || [];
    let steps = 0;
    let startedAt = 0;
    let running = false;
    for (const child of children) {
        if (child.role === "trace") {
            steps += (child.events || []).filter(ev => ev.kind === "tool_call").length;
            if (child.startedAt && (!startedAt || child.startedAt < startedAt)) startedAt = child.startedAt;
            running = running || Boolean(child.running);
        } else if (child.role !== "assistant") {
            steps += 1;
        }
    }
    const stats = t && t.stats;
    if (stats && Number.isFinite(Number(stats.tool_calls))) steps = Math.max(steps, Number(stats.tool_calls));
    const parts = [`${steps} step${steps === 1 ? "" : "s"}`];
    const seconds = stats ? Number(stats.wall_seconds) : (running && startedAt ? (Date.now() - startedAt) / 1000 : 0);
    const time = formatSeconds(seconds);
    if (stats) {
        const tokens = (Number(stats.input) || 0) + (Number(stats.output) || 0);
        if (tokens) parts.push(`${formatTokenCount(tokens)} tokens`);
        if (Number(stats.cost) > 0) parts.push(formatUsd(stats.cost));
    }
    return `${running ? "Working" : "Worked"}${time ? ` for ${time}` : ""} · ${parts.join(" · ")}`;
}

// Resolved-prompt breadcrumb helpers (G§9.9 "✓ Approved · write_file routes.py · 14:02").
function resolvedIsApproval(t) {
    return !!t && (t.shape === "tool_approval" || t.shape === "diff");
}
function resolvedVerb(t) {
    if (!t) return "";
    if (resolvedIsApproval(t)) {
        if (t.cancelled) return "Denied";
        return t.auto ? "Auto-approved" : "Approved";
    }
    return t.cancelled ? "Cancelled" : "Answered";
}
function resolvedSubject(t) {
    if (!t) return "";
    if (resolvedIsApproval(t)) {
        const target = String(t.target || "").split("/").pop();
        return [t.toolName || (t.shape === "diff" ? "change" : "tool"), target].filter(Boolean).join(" ");
    }
    return "";
}
function formatClock(ms) {
    const value = Number(ms) || 0;
    if (!value) return "";
    try {
        return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (e) { return ""; }
}

function _fmtTok(n) {
    n = Number(n) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
}

function subagentElapsed(a, _tick) {
    const elapsed = Number(a && a.elapsed) || 0;
    if (!a || !["running", "stuck", "stall"].includes(a.status)) return elapsed;
    const observedAt = Number(a.observed_at) || Date.now();
    return elapsed + Math.max(0, Date.now() - observedAt) / 1000;
}

function subagentTitle(a) {
    const title = String((a && a.title) || "").replace(/\s+/g, " ").trim();
    if (title) return title;
    const specialist = String((a && a.specialist_key) || "").replace(/[_-]+/g, " ").trim();
    if (specialist) return specialist.replace(/\b\w/g, c => c.toUpperCase()) + " task";
    return "Delegated task";
}

function subagentToolLabel(tool) {
    const value = String(tool || "").trim();
    const labels = {
        apply_patch: "Edit files",
        bash: "Run command",
        get_chunk: "Read source chunk",
        list_dir: "Inspect directory",
        read_file: "Read file",
        search_for_string: "Search code",
        spawn_agent: "Delegate task",
        web_search: "Search the web",
    };
    if (labels[value]) return labels[value];
    if (!value) return "Working";
    return value.replace(/[_-]+/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function subagentActionStatus(action) {
    if (!action) return "";
    if (action.status === "error") return "Failed";
    if (action.status === "done") return "Completed";
    return "In progress";
}

function summarizeSubagentPanel(p, _tick) {
    if (!p || !p.agents || !p.agents.length) return "subagents";
    const n = p.agents.length;
    const parts = [`${n} subagent${n > 1 ? "s" : ""}`];
    if (p.running) {
        const active = p.agents.filter(a => a.status === "running" || a.status === "stuck").length;
        parts.push(active === n ? "running" : `${active} running`);
    } else {
        const done = p.agents.filter(a => a.status === "done").length;
        const killed = p.agents.filter(a => a.status === "killed").length;
        const errored = p.agents.filter(a => a.status === "error").length;
        const bits = [];
        if (done) bits.push("done");
        if (killed) bits.push("killed");
        if (errored) bits.push("errored");
        parts.push(bits.join("/") || "done");
    }
    const elapsed = Math.max(0, ...p.agents.map(a => subagentElapsed(a, _tick)));
    if (elapsed) parts.push(`${elapsed.toFixed(1)}s`);
    const tok = p.agents.reduce((s, a) => s + (a.tokens_in || 0), 0);
    if (tok) parts.push(`${_fmtTok(tok)} tok`);
    return parts.join(" · ");
}

function subagentStatusText(a) {
    switch (a.status) {
        case "running": return a.last_tool ? subagentToolLabel(a.last_tool) : "Starting";
        case "stuck":   return `Stuck${a.repeat_count ? ` · ${a.repeat_count} repeats` : ""}`;
        case "killed":  return `Stopped${a.kill_reason ? ` · ${a.kill_reason}` : ""}`;
        case "error":   return "Failed";
        case "done":    return "Completed";
        default:        return a.status;
    }
}

// A write tool refused by the plan-mode pre_tool hook returns an envelope
// with error_code "plan_mode_blocked" (mu/agent/plan_mode.py).
function isPlanModeBlockedResult(value) {
    if (value == null) return false;
    if (typeof value === "string") return value.includes("plan_mode_blocked");
    if (typeof value === "object") {
        if (value.error_code === "plan_mode_blocked") return true;
        try { return JSON.stringify(value).includes("plan_mode_blocked"); } catch (e) { return false; }
    }
    return false;
}

function eventLabel(ev) {
    if (ev.kind === "tool_result" && ev.planBlocked) return "Blocked by plan mode";
    switch (ev.kind) {
        case "tool_call":   return "› tool";
        case "tool_result": return "↳ result";
        case "thinking":    return "thinking";
        case "info":        return "info";
        default:            return ev.kind;
    }
}

// ---------- prompt modal component ---------------------------------------
//
// Defined at module scope (not inside the modal template) because the
// modal HTML lives inside a `<template x-if>`. The browser treats
// `<template>` content as inert — scripts inside it never execute.
// Putting promptModal() here guarantees it's defined when Alpine
// evaluates `x-data="promptModal()"` on the modal mount.

function promptModal() {
    return {
        // Local mirror of the active prompt — sync() keeps it fresh.
        prompt: {},
        id: null,
        shape: "",
        description: "",
        multi: false,

        // Per-shape local form state.
        value: null,
        text: "",
        otherText: "",
        answers: {},
        remember: false,
        minutes: null,

        sync(active) {
            // x-effect calls this whenever the bound item changes.
            // The inline prompt cards iterate $store.prompts.queue, so
            // each card's `active` is its own queue entry (not the
            // head). Reset local form state only when the id changes
            // so re-renders don't clobber what the user has typed.
            if (!active) {
                this.id = null;
                this.prompt = {};
                this.shape = "";
                this.description = "";
                this.multi = false;
                return;
            }
            if (active.id === this.id) return;
            const p = active.prompt || {};
            this.id = active.id;
            this.prompt = p;
            this.shape = p.shape || "";
            this.description = String(p.description || p.message || "");
            this.multi = !!p.multi_select;
            this.value = this.multi ? [] : null;
            this.text = String(p.default || "");
            this.otherText = "";
            this.answers = {};
            this.remember = false;
            this.minutes = p.grant_minutes ? p.grant_minutes.value : null;
            // Announce the new prompt assertively (G§9.9). Focus is NOT moved
            // to Approve; see focusOnAppear().
            try { Alpine.store("prompts").announce(this.announcement()); } catch (e) { /* no store */ }
            // Apply syntax highlighting to any code fences in the
            // freshly-rendered title/description/options.
            queueMicrotask(() => highlightInScope(".modal"));
            queueMicrotask(() => typesetMathInScope(".modal"));
        },

        title() {
            switch (this.shape) {
                case "choice":
                case "choices":       return this.prompt.question || "choose";
                case "input":         return "input";
                case "confirm":       return "confirm";
                case "quiz":          return "quiz";
                case "tool_approval": return "approve tool call";
                case "diff":          return "review change";
                default:              return "prompt";
            }
        },
        // Title and description are model-authored. They commonly carry
        // markdown (code fences, inline `code`, lists, etc.) — render
        // them via marked so the user sees a parseable layout instead
        // of a single line of plaintext.
        titleHtml() { return renderMarkdownBlock(this.title()); },
        descriptionHtml() { return renderMarkdownBlock(this.description); },

        // ---------- Wash approval card (G§9.9, §9.10) -----------------
        // Presentation helpers only; submit()/cancel() payloads are unchanged.
        isApproval() { return ["tool_approval", "diff"].includes(this.shape); },
        target() {
            if (this.shape === "diff") return String(this.prompt.filename || this.prompt.path || "");
            return window.WashToolCard ? window.WashToolCard.primaryArg(this.prompt.tool_args) : "";
        },
        toolKind() {
            return window.WashToolCard ? window.WashToolCard.kindOf(this.prompt.tool_name) : "tool";
        },
        // A high-risk call escalates the card from attention to danger:
        // a server-supplied risk, an always-human policy, deletes, pushes and
        // shell commands that reach the network.
        risky() {
            if (!this.isApproval()) return false;
            if (this.prompt.risk) return true;
            if (this.prompt.approval_policy === "always_human") return true;
            const name = String(this.prompt.tool_name || "").toLowerCase();
            if (/(delete|remove|rm_|drop|push|force|destroy|kill)/.test(name)) return true;
            const command = this.shape === "tool_approval" && this.toolKind() === "shell" ? this.target() : "";
            return /\b(rm\s+-[a-z]*[rf]|git\s+push|curl|wget|ssh|scp|rsync|nc\s|sudo|mkfs|dd\s+if=|chmod\s+-R|docker\s+(rm|push))/i.test(command);
        },
        tone() {
            if (this.risky()) return "danger";
            return this.isApproval() ? "attention" : "accent";
        },
        chipLabel() { return this.isApproval() ? "Needs you" : "Question"; },
        // The human sentence in the card heading ("Edit 1 file", "Run `pytest -q`").
        headline() {
            if (this.shape === "diff") return `Review the change to ${this.target() || "a file"}`;
            if (this.shape !== "tool_approval") return this.title();
            const tool = String(this.prompt.tool_name || "a tool");
            const target = this.target();
            switch (this.toolKind()) {
                case "edit": return target ? `Permission to edit ${target.split("/").pop()}` : "Permission to edit files";
                case "shell": return target ? `Run \`${target.length > 80 ? target.slice(0, 79) + "…" : target}\`` : "Permission to run a command";
                case "web": return "Permission to reach the web";
                case "agent": return "Permission to start a sub-agent";
                default: return `Permission to use ${tool}`;
            }
        },
        headlineHtml() {
            return this.shape === "tool_approval" || this.shape === "diff"
                ? renderMarkdownInline(this.headline())
                : renderMarkdownBlock(this.title());
        },
        announcement() {
            if (this.isApproval()) return `Mucli needs your approval: ${this.headline().replace(/`/g, "")}`;
            return `Mucli has a question: ${String(this.title() || "").slice(0, 160)}`;
        },
        // Diff for the preview: the prompt's own diff, else the latest
        // proposed diff for the same file (the server publishes `diff`
        // events just before edit approvals), else a patch argument.
        previewDiff() {
            if (this.shape === "diff") return String(this.prompt.diff || "");
            const args = this.prompt.tool_args;
            if (args && typeof args === "object") {
                for (const key of ["patch", "diff", "unified_diff"]) {
                    if (typeof args[key] === "string" && /^(---|\+\+\+|@@|diff --git)/m.test(args[key])) return args[key];
                }
            }
            const recent = Alpine.store("chat").diffFor(this.target(), this.prompt.session_name);
            return recent ? recent.unified : "";
        },
        previewHtml() {
            const diff = this.previewDiff();
            if (diff && window.WashDiff) return window.WashDiff.renderDiffHTML(diff, { maxLines: 16, moreLabel: "the full arguments are below" });
            return "";
        },
        diffStats() {
            const diff = this.previewDiff();
            return diff && window.WashDiff ? window.WashDiff.stats(diff) : null;
        },
        commandPreview() {
            return this.shape === "tool_approval" && this.toolKind() === "shell" ? this.target() : "";
        },
        riskText() {
            if (this.prompt.risk) return String(this.prompt.risk);
            if (this.prompt.approval_policy === "always_human") return "Always asks a person";
            if (this.risky()) return "High-risk action";
            if (this.toolKind() === "edit") return "Modifies files";
            if (this.toolKind() === "shell") return "Runs a shell command";
            return "";
        },
        // Focus the heading when the card appears, unless the person is
        // typing somewhere else (then the live region announces it and the
        // top-bar ◆ chip jumps here). Programmatic focus does not arm the
        // ⏎ / a / d shortcuts; a pointer or keyboard move into the card does.
        focusOnAppear(el) {
            const active = document.activeElement;
            const typing = active && active !== document.body
                && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
            if (typing) return;
            requestAnimationFrame(() => {
                const heading = el.querySelector("[data-approval-heading]");
                if (heading && el.hasAttribute("data-current")) heading.focus({ preventScroll: true });
            });
        },
        arm(el) { el.dataset.armed = "true"; },
        // Card-scoped shortcuts: only when focus is on the card or its heading
        // (never inside a field or on another control) and the card is armed.
        onCardKey(event, el) {
            const t = event.target;
            if (!(t === el || (t && t.hasAttribute && t.hasAttribute("data-approval-heading")))) return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (el.dataset.armed !== "true") {
                if (event.key === "Tab") this.arm(el);
                return;
            }
            const key = event.key;
            if (key === "Enter") { event.preventDefault(); this.submit(); return; }
            if (this.isApproval() && (key === "a" || key === "A")) { event.preventDefault(); this.submit(); return; }
            if (this.isApproval() && (key === "d" || key === "D")) { event.preventDefault(); this.cancel(); return; }
            if (/^[1-9]$/.test(key) && ["choice", "choices"].includes(this.shape)) {
                const options = this.prompt.options || this.prompt.choices || [];
                const opt = options[Number(key) - 1];
                if (opt !== undefined) {
                    event.preventDefault();
                    const value = this.optValue(opt);
                    this.setChoice(value, this.multi ? !this.isChoiceSelected(value) : true);
                }
            }
        },

        // The pending window grant this prompt is about, if it is one.
        windowRequest() {
            const args = this.prompt?.tool_args;
            if (this.prompt?.tool_name !== "request_access" || args?.kind !== "window") return null;
            return Alpine.store("sandbox").grantsFor(Alpine.store("chat").currentName, "pending")
                .find(g => g.kind === "window" && g.target === args.target) || null;
        },
        okLabel() {
            switch (this.shape) {
                case "tool_approval": return this.windowRequest() ? "Approve and choose window" : "Approve";
                case "confirm":       return "Yes";
                case "diff":          return "Approve";
                default:              return "OK";
            }
        },
        optLabel(o) { return typeof o === "string" ? o : (o.label || o.name || JSON.stringify(o)); },
        // Inline-only markdown for option labels (so `code` renders but
        // a paragraph wrapper doesn't get inserted).
        optLabelHtml(o) { return renderMarkdownInline(this.optLabel(o)); },
        optValue(o) { return typeof o === "string" ? o : (o.value !== undefined ? o.value : (o.id || o.label)); },
        isChoiceSelected(value) {
            return this.multi
                ? Array.isArray(this.value) && this.value.includes(value)
                : this.value === value;
        },
        setChoice(value, checked) {
            if (!this.multi) {
                this.value = checked ? value : null;
                return;
            }
            const selected = Array.isArray(this.value) ? [...this.value] : [];
            const index = selected.indexOf(value);
            if (checked && index < 0) selected.push(value);
            if (!checked && index >= 0) selected.splice(index, 1);
            this.value = selected;
        },

        // Quiz options: the TUI submits the option STRING (q.options[idx]),
        // so the GUI does the same — graders expect the literal option
        // text, not an index or an id. Falls back gracefully for object
        // options.
        quizOptionValue(o) {
            if (typeof o === "string") return o;
            if (o == null) return "";
            if (o.value !== undefined) return o.value;
            if (o.label !== undefined) return o.label;
            return String(o);
        },
        quizOptionLabel(o) { return this.optLabel(o); },

        // Expose the inline-markdown helper inside the modal scope so
        // x-html template expressions can call it (e.g. for question
        // prompts that contain inline `code`).
        renderMarkdownInline(text) { return renderMarkdownInline(text); },
        formatArgs(args) {
            if (args === undefined || args === null) return "(no arguments)";
            try { return JSON.stringify(args, null, 2); }
            catch { return String(args); }
        },

        async submit() {
            if (!this.id) return;
            let payload;
            switch (this.shape) {
                case "choice":
                case "choices": {
                    const selected = Array.isArray(this.value)
                        ? this.value
                        : (this.value !== null && this.value !== undefined ? [this.value] : []);
                    const hasOther = selected.includes("__other__");
                    const real = selected.filter(v => v !== "__other__");
                    // `choice` is the tool-facing multi/single picker and
                    // returns all selected labels. `choices` is the runtime
                    // recovery picker (`prompt_choices`) and expects one
                    // scalar `value`; returning `selected` there silently
                    // caused it to fall back to retry every time.
                    payload = this.shape === "choices"
                        ? { value: real[0] || (hasOther ? this.otherText : "") }
                        : {
                            selected: real,
                            other_text: hasOther ? this.otherText : "",
                        };
                    break;
                }
                case "input":         payload = { value: this.text }; break;
                case "confirm":       payload = { value: true }; break;
                case "quiz":          payload = { answers: this.answers }; break;
                case "tool_approval":
                    payload = this.prompt.grant_minutes
                        ? { approved: true, remember: false, minutes: Number(this.minutes) || this.prompt.grant_minutes.value }
                        : { approved: true, remember: this.remember };
                    break;
                case "diff":          payload = { approved: true }; break;
                default:              payload = { value: this.value };
            }
            const windowGrant = this.shape === "tool_approval" ? this.windowRequest() : null;
            const answered = await Alpine.store("prompts").answer(this.id, payload);
            // Keep the prompt card in place if the POST did not reach the
            // server; otherwise the blocked agent thread has no way to
            // receive a recovery/retry/abort decision.
            if (!answered) return;
            Alpine.store("chat").addPromptResolved({
                shape: this.shape,
                title: this.title(),
                answer: this._summarizeAnswer(payload),
                toolName: this.prompt.tool_name || "",
                cancelled: false,
            });
            // Straight after the click, while the browser still allows its picker. If it
            // refuses, the session header offers "Choose window".
            if (windowGrant) Alpine.store("windowShare")?.choose({ ...windowGrant, status: "active" });
        },
        async cancel() {
            if (this.id) {
                const cancelled = await Alpine.store("prompts").cancel(this.id);
                if (!cancelled) return;
                Alpine.store("chat").addPromptResolved({
                    shape: this.shape,
                    title: this.title(),
                    answer: "",
                    toolName: this.prompt.tool_name || "",
                    cancelled: true,
                });
            } else {
                Alpine.store("prompts").queue.shift();
            }
        },

        _summarizeAnswer(payload) {
            switch (this.shape) {
                case "choice":
                case "choices": {
                    const sel = (payload && payload.selected) || [];
                    const other = (payload && payload.other_text) || "";
                    const parts = sel.slice();
                    if (other) parts.push(other);
                    return parts.length ? parts.join(", ") : "(none)";
                }
                case "input":         return String((payload && payload.value) || "");
                case "confirm":       return "yes";
                case "quiz": {
                    const a = (payload && payload.answers) || {};
                    const entries = Object.entries(a);
                    if (!entries.length) return "(no answers)";
                    // Show the answers themselves, not just the count.
                    return entries.map(([k, v]) => `${k}: ${v}`).join("; ");
                }
                case "tool_approval": {
                    const tool = this.prompt.tool_name ? ` \`${this.prompt.tool_name}\`` : "";
                    const remember = payload && payload.remember ? " (remembered)" : "";
                    return `approved${tool}${remember}`;
                }
                case "diff":          return "approved";
                default:              return String((payload && payload.value) || "");
            }
        },
    };
}

function autoSize(el) {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
}

// ---------- theme ----------------------------------------------------------
//
// The pre-paint bootstrap (templates/partials/theme_bootstrap.html) sets
// html[data-theme] to "paper" or "dusk" before first paint. route_theme.js
// (window.MuTheme) persists the preference and fires mucli-theme-change;
// these helpers forward the theme to visualization frames and redraw canvases.
// Code highlighting uses the token-driven Wash hljs theme, so no stylesheet swap.

function muWashTheme() {
    const t = document.documentElement.getAttribute("data-theme");
    return (t === "dusk" || t === "dark") ? "dusk" : "paper";
}

function applyTheme(wash) {
    wash = (wash === "dusk" || wash === "dark") ? "dusk" : "paper";
    document.documentElement.setAttribute("data-theme", wash);
    // Visualization artifacts keep the legacy light/dark contract in `theme`
    // and receive the Wash name in `wash`.
    const theme = wash === "dusk" ? "dark" : "light";
    document.querySelectorAll("iframe.visualization-frame").forEach((frame) => {
        try {
            frame.contentWindow?.postMessage({ type: "mucli-theme", theme, wash }, "*");
        } catch (e) { /* Sandboxed frames may be between navigations. */ }
    });
    // Canvas pixels do not inherit CSS variables. Redraw observability
    // visualisations after a theme switch so labels, grids, fills and the
    // current fingerprint use the matching contrast palette immediately.
    requestAnimationFrame(() => {
        try {
            const memory = window.Alpine && Alpine.store("memory");
            if (memory) memory._scheduleRender();
        } catch (e) { /* Alpine may not be initialised during first paint. */ }
    });
}

function visualizationThemeUrl(value, theme) {
    if (!value) return "";
    try {
        const url = new URL(value, window.location.origin);
        const light = theme === "light" || theme === "paper";
        url.searchParams.set("mucli_theme", light ? "light" : "dark");
        return url.origin === window.location.origin
            ? `${url.pathname}${url.search}${url.hash}`
            : url.toString();
    } catch (e) {
        return value;
    }
}

function toggleTheme() {
    if (window.MuTheme) { window.MuTheme.toggle(); return; }
    const next = muWashTheme() === "dusk" ? "paper" : "dusk";
    try { localStorage.setItem("mucli-theme", next); } catch (e) {}
    applyTheme(next);
}

// Re-highlight code blocks after theme flips so colors apply
// consistently to anything already rendered.
function rehighlightAll() {
    document.querySelectorAll("pre code").forEach((el) => {
        delete el.dataset.highlighted;
    });
    highlightAll();
}

document.addEventListener("DOMContentLoaded", () => {
    applyTheme(muWashTheme());
    Alpine.store("layout").init();
    // The /design gallery loads app.js only to replay canned events through
    // routeEvent() and the real chat templates; it never boots a session.
    if (window.MUCLI_GALLERY_REPLAY) return;
    bootSSE();
    Alpine.store("chat").loadHistory();
    Alpine.store("sessions").load();
    Alpine.store("threads").load();
    Alpine.store("tts").load();
    Alpine.store("stt").load();
    // mode.load() preloads the active mode's panel store via panelModes —
    // the panel populates the instant the user lands in a panel mode,
    // no extra mode-flip round-trip needed.
    Alpine.store("mode").load();
    // The plan (work items) is shown above the composer in every mode.
    Alpine.store("workPlan").load();
    Alpine.store("yolo").load();
    Alpine.store("sandbox").load();
    Alpine.store("sandbox").loadGrants();
    Alpine.store("planMode").load();
    Alpine.store("effort").load();
    Alpine.store("skills").load();
    Alpine.store("cmdComplete").load();
    Alpine.store("inspector").loadProviders();
    // /?settings=open (the Settings page's "Chat and workspace" link) opens the
    // settings drawer once, then drops the parameter so a reload doesn't reopen it.
    try {
        const url = new URL(location.href);
        if (url.searchParams.get("settings") === "open" && document.querySelector(".w-chat")) {
            url.searchParams.delete("settings");
            history.replaceState(history.state, "", url.pathname + url.search + url.hash);
            Alpine.store("inspector").openDrawer();
        }
    } catch (e) { console.error("settings=open", e); }
    // /?ask=<text> (other surfaces' "Ask about this", e.g. Orchestration's fleet results):
    // the text lands in the composer, focused and unsent, so the operator reviews it first.
    const prefillAsk = (text) => {
        const box = document.querySelector(".w-chat .w-composer__textarea");
        if (!box || !text) return false;
        box.value = String(text).slice(0, 4000);
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
        return true;
    };
    try {
        const url = new URL(location.href);
        const ask = url.searchParams.get("ask");
        if (ask) {
            url.searchParams.delete("ask");
            history.replaceState(history.state, "", url.pathname + url.search + url.hash);
            setTimeout(() => prefillAsk(ask), 0);
        }
    } catch (e) { console.error("ask", e); }
    // Inside the persistent shell the same links arrive as route changes: open the drawer
    // or fill the composer in place instead of reloading the chat view (wash_shell.js `mu:route`).
    window.addEventListener("mu:route", (event) => {
        try {
            const target = new URL(event.detail.href, location.href);
            if (target.pathname !== "/" || !document.querySelector(".w-chat")) return;
            if (target.searchParams.get("settings") === "open") {
                event.preventDefault();
                Alpine.store("inspector").openDrawer();
            } else if (target.searchParams.get("ask") && prefillAsk(target.searchParams.get("ask"))) {
                event.preventDefault();
            }
        } catch (e) { /* let the view reload */ }
    });
    // viewOnly: data shown only in the chat view is not polled while another
    // destination of the shell is on screen (the tab itself stays visible then).
    function pollVisible(storeName, interval, viewOnly = false) {
        let pending = false;
        const refresh = async () => {
            if (document.hidden || pending) return;
            if (viewOnly && window.MuLive && !window.MuLive.visible()) return;
            pending = true;
            try { await Alpine.store(storeName).load(); }
            finally { pending = false; }
        };
        const poll = () => { void refresh().catch(() => {}); };
        setInterval(poll, interval);
        document.addEventListener('visibilitychange', poll);
    }
    pollVisible('sessions', 5000);
    pollVisible('threads', 3000, true);
    pollVisible('loop', 5000, true);
    if (window.MuLive) window.MuLive.onChange(shown => {
        if (!shown) return;
        Alpine.store('threads').load();
        Alpine.store('loop').load();
    });
    // Live clock: bump while ANY session's turn is in flight so elapsed-time
    // labels update. Tool rows never bind to it: rebuilding a long activity
    // list twice a second locks the page, so their timers tick in place.
    setInterval(() => {
        if (document.hidden) return;
        const chat = Alpine.store("chat");
        let anyBusy = false;
        for (const key of Object.keys(chat.chats)) {
            if (chat.chats[key].busy) {
                chat.chats[key].clock = Date.now();
                anyBusy = true;
            }
        }
        if (anyBusy && window.WashToolCard) window.WashToolCard.tickTimers(document, Date.now());
    }, 500);
});

/* ==== Model pricing settings (moved from product.js: runtime store + API calls are not presentation-layer) ==== */
    document.addEventListener('alpine:init', () => {
        Alpine.store('pricingSettings', {
            loaded: false,
            loading: false,
            saving: false,
            dirty: false,
            error: '',
            provider: 'all',
            version: '',
            currency: 'USD',
            unit: 'per_million_tokens',
            models: [],
            configPath: '',
            activeConfigPath: '',
            defaultConfigPath: '',
            usingOverride: false,

            _applyCatalog(data) {
                const catalog = data && typeof data === 'object' ? data : {};
                this.version = String(catalog.version || 'custom');
                this.currency = String(catalog.currency || 'USD');
                this.unit = String(catalog.unit || 'per_million_tokens');
                this.models = Array.isArray(catalog.models)
                    ? catalog.models.map(row => ({ ...row }))
                    : [];
                this.configPath = String(catalog.config_path || '');
                this.activeConfigPath = String(catalog.active_config_path || '');
                this.defaultConfigPath = String(catalog.default_config_path || '');
                this.usingOverride = !!catalog.using_override;
                this.loaded = true;
                this.dirty = false;
                this.error = '';
            },

            async load(force = false) {
                if (this.loaded && !force) return;
                this.loading = true;
                this.error = '';
                try {
                    const response = await fetch('/api/providers/pricing', { cache: 'no-store' });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(data.detail || `pricing load failed (${response.status})`);
                    this._applyCatalog(data);
                } catch (error) {
                    this.error = String(error instanceof Error ? error.message : error);
                } finally {
                    this.loading = false;
                }
            },

            filteredModels() {
                const provider = String(this.provider || 'all').toLowerCase();
                if (provider === 'all') return this.models;
                return this.models.filter(row => String(row.provider || '').toLowerCase() === provider);
            },

            providerCount(provider) {
                const target = String(provider || '').toLowerCase();
                return this.models.filter(row => String(row.provider || '').toLowerCase() === target).length;
            },

            displayRate(value) {
                return value === null || value === undefined ? '' : String(value);
            },

            setRate(row, field, raw) {
                if (!row || !field) return;
                const text = String(raw ?? '').trim();
                if (!text) {
                    row[field] = null;
                    this.dirty = true;
                    return;
                }
                const value = Number(text);
                if (!Number.isFinite(value) || value < 0) {
                    this.error = `${field} must be a non-negative number`;
                    return;
                }
                row[field] = value;
                this.error = '';
                this.dirty = true;
            },

            setBilling(row, value) {
                if (!row) return;
                row.billing = String(value || 'unknown');
                this.dirty = true;
            },

            sourceLabel() {
                if (!this.loaded) return 'Pricing registry not loaded';
                if (this.usingOverride) return `Operator override · ${this.activeConfigPath || this.configPath}`;
                return `Packaged defaults · ${this.activeConfigPath || this.defaultConfigPath}`;
            },

            async save() {
                if (this.saving) return;
                this.saving = true;
                this.error = '';
                try {
                    const response = await fetch('/api/providers/pricing', {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            version: this.version || 'operator',
                            currency: this.currency || 'USD',
                            unit: this.unit || 'per_million_tokens',
                            models: this.models.map(row => ({ ...row })),
                        }),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(data.detail || `pricing save failed (${response.status})`);
                    this._applyCatalog(data);
                    Alpine.store('toast').show('Model pricing saved', 'success');
                } catch (error) {
                    this.error = String(error instanceof Error ? error.message : error);
                    Alpine.store('toast').show(this.error, 'error', 7000);
                } finally {
                    this.saving = false;
                }
            },

            async reset() {
                this.saving = true;
                this.error = '';
                try {
                    const response = await fetch('/api/providers/pricing/reset', { method: 'POST' });
                    const data = await response.json().catch(() => ({}));
                    if (!response.ok) throw new Error(data.detail || `pricing reset failed (${response.status})`);
                    this._applyCatalog(data);
                    Alpine.store('toast').show('Model pricing reset to packaged defaults', 'success');
                } catch (error) {
                    this.error = String(error instanceof Error ? error.message : error);
                    Alpine.store('toast').show(this.error, 'error', 7000);
                } finally {
                    this.saving = false;
                }
            },
        });
    });


    function installPricingSettings() {
        const tabs = document.querySelector('.inspector-tabs');
        const body = document.querySelector('.inspector-body');
        if (!tabs || !body || document.getElementById('pricing-settings-pane')) return;

        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'w-nav__item';
        tab.setAttribute(':class', "{ active: $store.inspector.tab === 'pricing' }");
        tab.setAttribute(':aria-selected', "$store.inspector.tab === 'pricing' ? 'true' : 'false'");
        tab.setAttribute('@click', "$store.inspector.setTab('pricing'); $store.pricingSettings.load()");
        tab.setAttribute('role', 'tab');
        tab.textContent = 'pricing';
        const settingsTab = Array.from(tabs.querySelectorAll('button')).find(
            button => button.textContent.trim().toLowerCase() === 'settings'
        );
        tabs.insertBefore(tab, settingsTab || null);

        const pane = document.createElement('section');
        pane.id = 'pricing-settings-pane';
        pane.className = 'settings-pane pricing-settings-pane';
        pane.setAttribute('role', 'tabpanel');
        pane.setAttribute('x-show', "$store.inspector.tab === 'pricing'");
        pane.innerHTML = `
            <div class="pricing-settings-head">
                <div>
                    <h3 class="pricing-settings-title">Model pricing</h3>
                    <p class="pricing-settings-copy">Edit the per-million token rates MuCLI uses for cost accounting. OpenAI, Gemini, Anthropic, and Ollama Cloud all use this registry. Local Ollama remains $0 attributable provider/API cost; host compute is intentionally separate.</p>
                </div>
                <a class="pricing-settings-advanced w-btn" data-variant="ghost" data-size="sm" href="/models/costs"><span>Advanced registry</span><span class="w-btn__chevron" aria-hidden="true">›</span></a>
            </div>

            <div class="pricing-settings-meta" x-show="$store.pricingSettings.loaded">
                <span class="pricing-settings-source" x-text="$store.pricingSettings.sourceLabel()" :title="$store.pricingSettings.activeConfigPath || $store.pricingSettings.configPath"></span>
                <span class="pricing-settings-state w-chip"
                      :data-tone="$store.pricingSettings.usingOverride ? 'accent' : 'neutral'"
                      :class="{ 'is-override': $store.pricingSettings.usingOverride }"
                      x-text="$store.pricingSettings.usingOverride ? 'override active' : 'defaults'"></span>
            </div>

            <div class="pricing-provider-filter w-tabs" role="tablist" aria-label="Pricing providers" x-show="$store.pricingSettings.loaded">
                <button type="button" class="w-tabs__tab" role="tab" :aria-selected="$store.pricingSettings.provider === 'all' ? 'true' : 'false'" :class="{ active: $store.pricingSettings.provider === 'all' }" @click="$store.pricingSettings.provider = 'all'">all</button>
                <button type="button" class="w-tabs__tab" role="tab" :aria-selected="$store.pricingSettings.provider === 'openai' ? 'true' : 'false'" :class="{ active: $store.pricingSettings.provider === 'openai' }" @click="$store.pricingSettings.provider = 'openai'">OpenAI <span class="w-count" x-text="$store.pricingSettings.providerCount('openai')"></span></button>
                <button type="button" class="w-tabs__tab" role="tab" :aria-selected="$store.pricingSettings.provider === 'gemini' ? 'true' : 'false'" :class="{ active: $store.pricingSettings.provider === 'gemini' }" @click="$store.pricingSettings.provider = 'gemini'">Gemini <span class="w-count" x-text="$store.pricingSettings.providerCount('gemini')"></span></button>
                <button type="button" class="w-tabs__tab" role="tab" :aria-selected="$store.pricingSettings.provider === 'anthropic' ? 'true' : 'false'" :class="{ active: $store.pricingSettings.provider === 'anthropic' }" @click="$store.pricingSettings.provider = 'anthropic'">Anthropic <span class="w-count" x-text="$store.pricingSettings.providerCount('anthropic')"></span></button>
                <button type="button" class="w-tabs__tab" role="tab" :aria-selected="$store.pricingSettings.provider === 'ollama' ? 'true' : 'false'" :class="{ active: $store.pricingSettings.provider === 'ollama' }" @click="$store.pricingSettings.provider = 'ollama'">Ollama <span class="w-count" x-text="$store.pricingSettings.providerCount('ollama')"></span></button>
                <button type="button" class="pricing-refresh-button w-btn" data-variant="ghost" data-size="sm" @click="$store.pricingSettings.load(true)"><span>Refresh</span></button>
            </div>

            <div class="pricing-settings-error" role="alert" x-show="$store.pricingSettings.error" x-text="$store.pricingSettings.error"></div>
            <div class="pricing-settings-empty" x-show="$store.pricingSettings.loading">Loading model pricing…</div>

            <div class="pricing-model-list" x-show="$store.pricingSettings.loaded && !$store.pricingSettings.loading">
                <template x-for="row in $store.pricingSettings.filteredModels()" :key="row.provider + ':' + row.key">
                    <article class="pricing-model-row">
                        <div class="pricing-model-head">
                            <span class="pricing-provider-badge w-chip" data-variant="meta" x-text="row.provider"></span>
                            <span class="pricing-model-name" x-text="row.key" :title="row.key"></span>
                            <span class="w-select pricing-billing-wrap"><select class="pricing-billing-select w-select__control" aria-label="Billing mode" :value="row.billing" @change="$store.pricingSettings.setBilling(row, $event.target.value)">
                                <option value="token">token priced</option>
                                <option value="estimated_token">estimated token</option>
                                <option value="local">local / $0 API</option>
                                <option value="unknown">unpriced</option>
                            </select></span>
                        </div>
                        <div class="pricing-capability-map">
                            <div class="pricing-capability-line">
                                <span class="pricing-capability-label">inputs</span>
                                <template x-for="modality in (row.input_modalities || ['text'])" :key="'in:' + modality">
                                    <span class="pricing-capability-chip is-input w-chip" data-tone="accent" x-text="modality"></span>
                                </template>
                            </div>
                            <div class="pricing-capability-line">
                                <span class="pricing-capability-label">outputs</span>
                                <template x-for="modality in (row.output_modalities || ['text'])" :key="'out:' + modality">
                                    <span class="pricing-capability-chip w-chip" data-variant="meta" x-text="modality"></span>
                                </template>
                            </div>
                            <div class="pricing-capability-line" x-show="(row.capabilities || []).length">
                                <span class="pricing-capability-label">features</span>
                                <template x-for="capability in (row.capabilities || [])" :key="'cap:' + capability">
                                    <span class="pricing-capability-chip is-feature w-chip" x-text="String(capability).replaceAll('_', ' ')"></span>
                                </template>
                            </div>
                        </div>
                        <div class="pricing-rate-grid">
                            <label class="pricing-rate-field w-field">
                                <span class="w-field__label">Input / 1M</span>
                                <input type="number" class="w-input" data-mono min="0" step="0.001"
                                       :disabled="row.billing === 'local' || row.billing === 'unknown'"
                                       :value="$store.pricingSettings.displayRate(row.input_per_million)"
                                       @input="$store.pricingSettings.setRate(row, 'input_per_million', $event.target.value)">
                            </label>
                            <label class="pricing-rate-field w-field">
                                <span class="w-field__label">Cached input / 1M</span>
                                <input type="number" class="w-input" data-mono min="0" step="0.001"
                                       :disabled="row.billing === 'local' || row.billing === 'unknown'"
                                       :value="$store.pricingSettings.displayRate(row.cached_input_per_million)"
                                       @input="$store.pricingSettings.setRate(row, 'cached_input_per_million', $event.target.value)">
                            </label>
                            <label class="pricing-rate-field w-field">
                                <span class="w-field__label">Output / 1M</span>
                                <input type="number" class="w-input" data-mono min="0" step="0.001"
                                       :disabled="row.billing === 'local' || row.billing === 'unknown'"
                                       :value="$store.pricingSettings.displayRate(row.output_per_million)"
                                       @input="$store.pricingSettings.setRate(row, 'output_per_million', $event.target.value)">
                            </label>
                        </div>
                        <p class="pricing-model-note" x-show="row.billing === 'local'">Local Ollama provider/API cost is recorded as $0. Host GPU/CPU economics are not included.</p>
                        <p class="pricing-model-note" x-show="row.billing === 'unknown'">This model remains unpriced until you select token pricing and enter rates.</p>
                        <p class="pricing-model-note" x-show="row.notes && row.billing !== 'local' && row.billing !== 'unknown'" x-text="row.notes"></p>
                    </article>
                </template>
            </div>

            <div class="pricing-settings-empty" x-show="$store.pricingSettings.loaded && !$store.pricingSettings.loading && $store.pricingSettings.filteredModels().length === 0">No pricing rows for this provider.</div>

            <div class="pricing-settings-actions" x-show="$store.pricingSettings.loaded">
                <span class="pricing-settings-dirty" x-text="$store.pricingSettings.dirty ? 'Unsaved pricing changes' : ($store.pricingSettings.usingOverride ? 'Operator pricing override active' : 'Using packaged defaults')"></span>
                <div class="pricing-settings-buttons">
                    <button type="button" class="w-btn" data-variant="secondary" @click="$store.confirm.ask('Reset all model pricing to packaged defaults?', $event, () => $store.pricingSettings.reset(), {danger:true})"><span>Reset</span></button>
                    <button type="button" class="w-btn" data-variant="primary" :disabled="!$store.pricingSettings.dirty || $store.pricingSettings.saving" @click="$store.pricingSettings.save()" x-text="$store.pricingSettings.saving ? 'Saving…' : 'Save pricing'"></button>
                </div>
            </div>
        `;
        body.appendChild(pane);

        if (window.Alpine && typeof Alpine.initTree === 'function') {
            Alpine.initTree(tab);
            Alpine.initTree(pane);
        }
    }


document.addEventListener('DOMContentLoaded', () => {
    if (typeof installPricingSettings === 'function') installPricingSettings();
});
