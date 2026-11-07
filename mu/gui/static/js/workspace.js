// Workspace view (RHS panel): an editor-style layout over the attached git workspace —
// an activity bar (Explorer, Source control, History, Hotspots, Notes, Board), a sidebar,
// editor tabs for files, diffs, commits and the hotspot map, and a status bar.
//
// Pure helpers live on window.MuWorkspace (tested in tests/gui/frontend/workspace.test.cjs);
// the Alpine store "workspace" fetches /api/code/* and /api/files/read|save, and owns the
// open documents, their edit buffers, the sidebar and zen state. The explorer tree reuses the
// "files" store (/api/files/tree, create).
(function (root) {
    // Flatten the files store's nested tree into visible rows with a depth, so the
    // template renders any depth with one x-for (the old panel stopped at two levels).
    function flattenTree(nodes, expanded, depth = 0, out = []) {
        for (const n of nodes || []) {
            out.push({ path: n.path, name: n.name, isDir: !!n.is_dir, depth, open: !!(expanded && expanded[n.path]) });
            if (n.is_dir && expanded && expanded[n.path] && Array.isArray(n.children)) {
                flattenTree(n.children, expanded, depth + 1, out);
            }
        }
        return out;
    }

    // The composer token the server expands into the commit's detail (see
    // mu/gui/routers/workspace_code.expand_commit_refs).
    function commitRef(commit) {
        return `@commit:${commit.short || String(commit.sha || "").slice(0, 8)}`;
    }

    function relativeTime(iso, now = Date.now()) {
        const t = Date.parse(iso);
        if (!Number.isFinite(t)) return "";
        const s = Math.max(0, Math.round((now - t) / 1000));
        if (s < 60) return "just now";
        const units = [[60, "m"], [24, "h"], [30, "d"], [12, "mo"]];
        let v = Math.floor(s / 60);
        for (let i = 0; i < units.length; i++) {
            const [size, label] = units[i];
            if (v < size || i === units.length - 1) return `${v}${label} ago`;
            v = Math.floor(v / size);
        }
        return `${v}y ago`;
    }

    function filterCommits(commits, query) {
        const q = String(query || "").trim().toLowerCase();
        if (!q) return commits || [];
        return (commits || []).filter(c =>
            [c.sha, c.subject, c.author].some(v => String(v || "").toLowerCase().includes(q)));
    }


    // ── Flow graph ───────────────────────────────────────────────────────
    // Lay commits (newest first, topological) into lanes. Each row gets its own
    // lane, the lane count at that row, and segments split at the row's middle:
    // "top" runs from the row above into the node (or straight through), "bottom"
    // runs from the node (or straight through) down to the row below.
    const LANE_COLOURS = 7;

    function layoutGraph(commits) {
        const lanes = [];       // lanes[i] = sha expected next in lane i (null = free)
        const colours = [];     // colours[i] = colour index of lane i
        let nextColour = 0;
        const rows = [];
        let width = 0;
        const take = () => { const c = nextColour; nextColour = (nextColour + 1) % LANE_COLOURS; return c; };
        for (const c of commits || []) {
            const segs = [];
            let lane = lanes.indexOf(c.sha);
            if (lane === -1) {
                lane = lanes.indexOf(null);
                if (lane === -1) { lane = lanes.length; lanes.push(null); }
                colours[lane] = take();
            }
            const colour = colours[lane];
            // Top half: every live lane continues; lanes waiting for this commit join it.
            lanes.forEach((sha, i) => {
                if (sha === null) return;
                if (sha === c.sha) segs.push({ from: i, to: lane, half: "top", colour: colours[i] });
                else segs.push({ from: i, to: i, half: "top", colour: colours[i] });
            });
            lanes.forEach((sha, i) => { if (sha === c.sha && i !== lane) lanes[i] = null; });
            const parents = c.parents || [];
            lanes[lane] = parents[0] || null;
            for (const p of parents.slice(1)) {
                let k = lanes.indexOf(p);
                if (k === -1) {
                    k = lanes.indexOf(null);
                    if (k === -1) { k = lanes.length; lanes.push(null); }
                    lanes[k] = p;
                    colours[k] = take();
                }
                segs.push({ from: lane, to: k, half: "bottom", colour: colours[k] });
            }
            // Bottom half: live lanes continue down (the node's own lane only if it has a parent).
            lanes.forEach((sha, i) => {
                if (sha === null) return;
                if (i === lane || !segs.some(s => s.half === "bottom" && s.to === i)) {
                    segs.push({ from: i, to: i, half: "bottom", colour: colours[i] });
                }
            });
            while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
            const used = Math.max(lane + 1, ...segs.map(s => Math.max(s.from, s.to) + 1));
            width = Math.max(width, used);
            rows.push({ sha: c.sha, lane, colour, segs, merge: parents.length > 1 });
        }
        return { rows, width };
    }

    // One row of the graph as SVG markup. Only numbers and fixed class names go in.
    function rowSvg(row, lanes, opts = {}) {
        const step = opts.step || 12, h = opts.height || 28, r = opts.radius || 4;
        const x = i => step / 2 + i * step;
        const mid = h / 2;
        const paths = row.segs.map(s => {
            const [y1, y2] = s.half === "top" ? [0, mid] : [mid, h];
            const x1 = x(s.from), x2 = x(s.to);
            const d = x1 === x2
                ? `M${x1} ${y1}V${y2}`
                : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`;
            return `<path class="ws-lane" data-c="${Number(s.colour)}" d="${d}"/>`;
        }).join("");
        const node = `<circle class="ws-node" data-c="${Number(row.colour)}"${row.merge ? ' data-merge=""' : ""} cx="${x(row.lane)}" cy="${mid}" r="${r}"/>`;
        const w = Math.max(1, lanes) * step;
        return `<svg class="ws-graph" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">${paths}${node}</svg>`;
    }

    // ── Churn heatmap ────────────────────────────────────────────────────
    // Files → a directory tree; folders sum churn and keep their hottest commit count.
    function buildTree(files) {
        const root = { name: "", path: "", isDir: true, churn: 0, commits: 0, files: 0, children: [] };
        for (const f of files || []) {
            const parts = String(f.path).split("/");
            let node = root;
            node.churn += f.churn; node.commits = Math.max(node.commits, f.commits); node.files += 1;
            parts.forEach((name, i) => {
                const path = parts.slice(0, i + 1).join("/");
                const leaf = i === parts.length - 1;
                let child = node.children.find(n => n.name === name);
                if (!child) {
                    child = leaf
                        ? { ...f, name, path, isDir: false, files: 1 }
                        : { name, path, isDir: true, churn: 0, commits: 0, files: 0, children: [] };
                    node.children.push(child);
                }
                if (!leaf) { child.churn += f.churn; child.commits = Math.max(child.commits, f.commits); child.files += 1; }
                node = child;
            });
        }
        const sort = n => { if (n.children) { n.children.sort((a, b) => b.churn - a.churn || a.name.localeCompare(b.name)); n.children.forEach(sort); } };
        sort(root);
        return root;
    }

    function nodeAt(tree, path) {
        if (!path) return tree;
        let node = tree;
        for (const name of path.split("/")) {
            node = (node.children || []).find(n => n.name === name);
            if (!node) return tree;
        }
        return node;
    }

    // Squarified treemap (Bruls et al.): items [{value, ...}] sorted desc → rects in (x, y, w, h).
    function squarify(items, x, y, w, h) {
        const out = [];
        const list = (items || []).filter(i => i.value > 0);
        const total = list.reduce((a, i) => a + i.value, 0);
        if (!total || w <= 0 || h <= 0) return out;
        const scale = (w * h) / total;
        let rest = list.map(i => ({ item: i, area: i.value * scale }));
        const worst = (row, side) => {
            const sum = row.reduce((a, r) => a + r.area, 0);
            const max = Math.max(...row.map(r => r.area)), min = Math.min(...row.map(r => r.area));
            return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
        };
        while (rest.length) {
            const side = Math.min(w, h);
            let row = [rest[0]];
            let i = 1;
            while (i < rest.length && worst(row.concat(rest[i]), side) <= worst(row, side)) { row.push(rest[i]); i += 1; }
            rest = rest.slice(i);
            const sum = row.reduce((a, r) => a + r.area, 0);
            if (w >= h) {
                const cw = sum / h; let cy = y;
                for (const r of row) { const ch = r.area / cw; out.push({ ...r.item, x, y: cy, w: cw, h: ch }); cy += ch; }
                x += cw; w -= cw;
            } else {
                const ch = sum / w; let cx = x;
                for (const r of row) { const cw = r.area / ch; out.push({ ...r.item, x: cx, y, w: cw, h: ch }); cx += cw; }
                y += ch; h -= ch;
            }
        }
        return out;
    }

    // Heat bucket 0..5 on a log scale (one hot file must not flatten the rest).
    function heat(value, max) {
        if (!(value > 0) || !(max > 0)) return 0;
        return Math.min(5, Math.max(1, Math.ceil((5 * Math.log1p(value)) / Math.log1p(max))));
    }

    // ── Editor helpers ───────────────────────────────────────────────────
    // Extension (or whole file name) → highlight.js language. Anything unknown is
    // plain text: auto-detection is slow and often wrong on partial files.
    const EXT_LANG = {
        py: "python", pyi: "python", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
        ts: "typescript", tsx: "typescript", json: "json", jsonl: "json", css: "css", scss: "scss", less: "less",
        html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml", md: "markdown", markdown: "markdown",
        sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", cfg: "ini",
        conf: "ini", rs: "rust", go: "go", java: "java", kt: "kotlin", kts: "kotlin", rb: "ruby", c: "c", h: "c",
        cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", sql: "sql", swift: "swift", php: "php", lua: "lua",
        r: "r", pl: "perl", graphql: "graphql", gql: "graphql", diff: "diff", patch: "diff",
    };
    const NAME_LANG = { makefile: "makefile", dockerfile: "bash", ".bashrc": "bash", ".zshrc": "bash", ".gitignore": "bash", ".env": "bash" };
    const LANG_LABEL = {
        python: "Python", javascript: "JavaScript", typescript: "TypeScript", json: "JSON", css: "CSS", scss: "SCSS",
        less: "Less", xml: "HTML/XML", markdown: "Markdown", bash: "Shell", yaml: "YAML", ini: "TOML/INI", rust: "Rust",
        go: "Go", java: "Java", kotlin: "Kotlin", ruby: "Ruby", c: "C", cpp: "C++", csharp: "C#", sql: "SQL",
        swift: "Swift", php: "PHP", lua: "Lua", r: "R", perl: "Perl", graphql: "GraphQL", diff: "Diff",
        makefile: "Makefile", plaintext: "Plain text",
    };
    const HIGHLIGHT_CAP = 400000;   // characters; bigger files render as plain text

    function baseName(path) { return String(path || "").split("/").filter(Boolean).pop() || ""; }

    function languageFor(path) {
        const name = baseName(path).toLowerCase();
        if (NAME_LANG[name]) return NAME_LANG[name];
        const m = /\.([a-z0-9]+)$/.exec(name);
        return (m && EXT_LANG[m[1]]) || "plaintext";
    }

    function languageLabel(lang) { return LANG_LABEL[lang] || lang || "Plain text"; }

    function escapeHtml(text) {
        return String(text == null ? "" : text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    // Whole-file highlight for the editor's backdrop. Always returns markup that is
    // safe for x-html: hljs output (escaped by hljs) or the escaped text.
    function highlightCode(code, lang, hljs) {
        const text = String(code || "");
        if (!hljs || !lang || lang === "plaintext" || text.length > HIGHLIGHT_CAP) return escapeHtml(text);
        if (hljs.getLanguage && !hljs.getLanguage(lang)) return escapeHtml(text);
        try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; }
        catch (e) { return escapeHtml(text); }
    }

    function lineCount(text) {
        let n = 1;
        const s = String(text || "");
        for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n += 1;
        return n;
    }

    // Caret offset → 1-based line and column (the status bar's "Ln, Col").
    function caretPosition(text, offset) {
        const before = String(text || "").slice(0, Math.max(0, offset || 0));
        const nl = before.lastIndexOf("\n");
        return { line: lineCount(before), col: before.length - nl };
    }

    // A unified diff → one raw chunk per file, so a single file's diff opens on its own.
    function splitDiff(text) {
        const out = [];
        for (const chunk of String(text || "").split(/^(?=diff --git )/m)) {
            if (!chunk.startsWith("diff --git ")) continue;
            const head = chunk.slice(0, (chunk.indexOf("\n") + 1 || chunk.length + 1) - 1);
            const m = / b\/(.+)$/.exec(head);
            let add = 0, del = 0;
            for (const line of chunk.split("\n")) {
                if (line.startsWith("+++") || line.startsWith("---")) continue;
                if (line.startsWith("+")) add += 1;
                else if (line.startsWith("-")) del += 1;
            }
            out.push({ path: m ? m[1] : head.slice(11), add, del, text: chunk });
        }
        return out;
    }

    // Path segments below the workspace root, for the editor breadcrumbs.
    function breadcrumbs(path, roots) {
        const p = String(path || "");
        const root = (roots || []).map(r => String(r.path || r)).filter(r => p === r || p.startsWith(r + "/"))
            .sort((a, b) => b.length - a.length)[0];
        const rel = root ? p.slice(root.length).replace(/^\//, "") : p.replace(/^\//, "");
        const parts = rel.split("/").filter(Boolean);
        return root ? [baseName(root)].concat(parts) : parts;
    }

    // git status word → the one-letter badge source control shows.
    const STATUS_LETTER = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U" };
    function statusLetter(status) { return STATUS_LETTER[status] || "M"; }

    // The colour family of a file's icon (by language), from the Wash lane palette.
    const LANG_HUE = {
        python: 5, javascript: 6, typescript: 0, json: 1, css: 4, scss: 4, less: 4, xml: 1, markdown: 2,
        bash: 3, yaml: 2, ini: 2, rust: 1, go: 0, java: 4, kotlin: 2, ruby: 4, c: 5, cpp: 5, csharp: 3, sql: 6,
        swift: 1, php: 2, lua: 5, diff: 3, makefile: 3,
    };
    function fileHue(path) {
        const h = LANG_HUE[languageFor(path)];
        return h === undefined ? null : h;
    }

    root.MuWorkspace = {
        flattenTree, commitRef, relativeTime, filterCommits, layoutGraph, rowSvg, buildTree, nodeAt, squarify, heat,
        languageFor, languageLabel, highlightCode, escapeHtml, lineCount, caretPosition, splitDiff, breadcrumbs, statusLetter,
        fileHue, baseName, LANE_COLOURS, HIGHLIGHT_CAP,
    };

    if (typeof document === "undefined" || !root.Alpine && typeof root.addEventListener !== "function") return;

    // Thrown when a reply arrives for a session the view has since left.
    class StaleReply extends Error {}

    async function getJson(url, init) {
        const r = await fetch(url, init);
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || `${url} failed (${r.status})`);
        return d;
    }

    const ACTIVITY_KEY = "mucli-workspace-activity";
    const NARROW_PX = 720;          // below this the sidebar and the editor take turns
    const OLD_TAB = { changes: "scm", files: "explorer" };

    document.addEventListener("alpine:init", () => {
        Alpine.store("workspace", {
            // Layout: the activity bar picks the sidebar; documents open as editor tabs.
            activity: "scm",        // explorer | scm | history | hotspots | notes | board
            sidebarOpen: true,      // wide panels: the sidebar beside the editor (toggled by the active activity)
            pane: "side",           // narrow panels: which one fills the panel, "side" or "editor"
            narrow: false,
            zen: false,
            docs: [],               // open editor tabs (file | diff | commit | hotspots)
            activeId: "",
            error: "",
            loading: false,
            status: null,           // /api/code/status
            changeFiles: [],        // per-file chunks of status.diff
            commits: [],
            commitQuery: "",
            moreCommits: true,
            graph: { rows: [], width: 1 },
            churn: null,            // /api/code/churn
            churnDays: 90,
            hotPath: "",            // drill-down folder in the heatmap
            hotFile: null,          // selected hotspot file
            fileLog: [],            // commits touching hotFile
            notes: "",
            notesSaved: "",
            notesState: "",         // "", "saving", "saved"
            board: null,
            _notesTimer: null,
            _session: null,         // the session the cached data belongs to
            _gen: 0,                // bumped on a session switch; older replies are dropped
            _inflight: {},          // loader → its running promise, so overlapping loads fetch once
            _hlFrames: {},

            init() {
                try {
                    const saved = localStorage.getItem(ACTIVITY_KEY) || OLD_TAB[localStorage.getItem("mucli-workspace-tab")];
                    if (saved) this.activity = saved;
                } catch (e) { /* private mode */ }
                document.addEventListener("keydown", (e) => {
                    if (e.key === "Escape" && this.zen) this.setZen(false);
                });
            },
            // The panel reports its width: narrow panels show the sidebar or the editor, not both.
            observe(el) {
                if (!el || typeof ResizeObserver === "undefined") return;
                const apply = () => { if (el.clientWidth) this.narrow = el.clientWidth < NARROW_PX; };
                new ResizeObserver(apply).observe(el);
                apply();
            },

            get activities() {
                const list = [
                    { id: "explorer", label: "Explorer", icon: "i-file-text" },
                    { id: "scm", label: "Source control", icon: "i-git-branch", count: (this.status && this.status.files.length) || 0 },
                    { id: "history", label: "History", icon: "i-history" },
                    { id: "hotspots", label: "Hotspots", icon: "i-activity" },
                    { id: "notes", label: "Notes", icon: "i-pencil" },
                ];
                if (Alpine.store("mode").realMode === "feature") list.push({ id: "board", label: "Board", icon: "i-layout-dashboard" });
                return list;
            },
            get activityLabel() { return (this.activities.find(a => a.id === this.activity) || {}).label || ""; },
            get activeDoc() { return this.docs.find(d => d.id === this.activeId) || null; },
            // Narrow panels show one pane; with nothing open that is always the sidebar.
            get showSidebar() { return this.narrow ? (this.pane === "side" || !this.docs.length) : this.sidebarOpen; },
            showEditor() { this.pane = "editor"; },

            // Cached data is per session; a switch clears it before anything reads it.
            async _syncSession() {
                const session = Alpine.store("sessions").current || null;
                if (session !== this._session) await this._reset(session);
            },
            async load() {
                await this._syncSession();
                if (!this.activities.some(a => a.id === this.activity)) this.activity = "scm";
                if (!this.status) this.loadChanges();
                await this._loadActivity(this.activity);
            },
            async setActivity(id) {
                await this._syncSession();
                // Clicking the open activity again folds the sidebar away (back to the editor).
                if (id === this.activity && this.showSidebar && (this.docs.length || !this.narrow)) {
                    if (this.narrow) this.pane = "editor"; else this.sidebarOpen = false;
                    return;
                }
                this.activity = id;
                this.sidebarOpen = true;
                this.pane = "side";
                this.error = "";
                try { localStorage.setItem(ACTIVITY_KEY, id); } catch (e) { /* private mode */ }
                await this._loadActivity(id);
            },
            async _loadActivity(id) {
                if (id === "scm") await this.loadChanges();
                else if (id === "history") { if (!this.commits.length) await this.loadHistory(); }
                else if (id === "hotspots") { if (!this.churn) await this.loadChurn(); this.openHotspots({ reveal: !this.narrow }); }
                else if (id === "notes") await this.loadNotes();
                else if (id === "board") await this.loadBoard();
                else if (id === "explorer") { const f = Alpine.store("files"); if (!f.roots.length) await f.load(); }
            },
            async refresh() {
                await this._syncSession();
                if (this.activity === "history") { this.commits = []; this.moreCommits = true; }
                if (this.activity === "hotspots") this.churn = null;
                if (this.activity === "explorer") await Alpine.store("files").refreshTree();
                else await this._loadActivity(this.activity);
                if (this.activity !== "scm") await this.loadChanges();
                const doc = this.activeDoc;
                if (doc && doc.kind === "file" && !this.isDirty(doc)) await this._readInto(doc);
            },
            async _guard(fn) {
                this.loading = true;
                try { await fn(); }
                catch (e) { if (!(e instanceof StaleReply)) this.error = e.message || String(e); }
                finally { this.loading = false; }
            },
            // Overlapping calls (a session switch reloads the panel twice) share one request,
            // so a page of history is never appended twice.
            _once(key, fn) {
                const k = `${key}:${this._gen}`;
                if (!this._inflight[k]) this._inflight[k] = fn().finally(() => { delete this._inflight[k]; });
                return this._inflight[k];
            },
            // A GET for the current session; a reply that lands after a switch is dropped.
            async _get(url) {
                const gen = this._gen;
                const data = await getJson(url);
                if (gen !== this._gen) throw new StaleReply(url);
                return data;
            },
            // Everything here belongs to one session's workspace: a switch starts clean
            // (open tabs, history, hotspots, notes, the explorer tree).
            async _reset(session) {
                const dirty = this._session !== null && this.dirtyCount;
                this._session = session;
                this._gen += 1;
                clearTimeout(this._notesTimer);
                Object.values(this._hlFrames).forEach(id => cancelAnimationFrame(id));
                // Close the tabs first and let Alpine tear them down, so their bindings never
                // see the data below go null in the same tick.
                this.activeId = "";
                this.docs = [];
                this.hotFile = null;
                await Alpine.nextTick();
                Object.assign(this, {
                    pane: "side", error: "", loading: false,
                    status: null, changeFiles: [], commits: [], commitQuery: "", moreCommits: true,
                    graph: { rows: [], width: 1 }, churn: null, hotPath: "", hotFile: null, fileLog: [],
                    notes: "", notesSaved: "", notesState: "", board: null, _notesTimer: null, _hlFrames: {},
                });
                Object.assign(Alpine.store("files"), { roots: [], expanded: {}, selectedPath: "", newPrompt: null });
                if (dirty) Alpine.store("toast").show(`Closed ${dirty} unsaved file${dirty === 1 ? "" : "s"} from the previous session.`, "warn", 6000);
            },

            // ── Source control ──────────────────────────────────────────
            loadChanges() {
                return this._once("loadChanges", () => this._guard(async () => {
                    this.status = await this._get("/api/code/status");
                    this.changeFiles = MuWorkspace.splitDiff(this.status.diff);
                    // Open diff tabs follow the working tree.
                    for (const doc of this.docs.filter(d => d.kind === "diff")) this._readDiff(doc);
                }));
            },
            get changeRows() {
                if (!this.status) return [];
                return this.status.files.map(f => {
                    const parts = f.path.split("/");
                    const name = parts.pop();
                    const chunk = this.changeFiles.find(c => c.path === f.path);
                    return { ...f, name, dir: parts.join("/"), letter: MuWorkspace.statusLetter(f.status),
                        hue: MuWorkspace.fileHue(f.path), add: chunk ? chunk.add : 0, del: chunk ? chunk.del : 0 };
                });
            },
            _diffHtml(text, path) {
                if (!text) return '<p class="ws-doc__note">No textual changes (binary file, or the change was reverted).</p>';
                if (window.WashDiff) return window.WashDiff.renderDiffHTML(text, { filename: path });
                return `<pre class="ws-plain">${MuWorkspace.escapeHtml(text)}</pre>`;
            },
            // A changed file opens its own diff (fetched per file, so a huge working tree
            // never truncates it away; an untracked file shows as all added).
            async openChange(f) {
                const id = `diff:${f.path}`;
                if (!this.docs.some(d => d.id === id)) {
                    const chunk = this.changeFiles.find(c => c.path === f.path);
                    this.docs.push({ id, kind: "diff", title: MuWorkspace.baseName(f.path), path: `${this.status.root}/${f.path}`,
                        rel: f.path, status: f.status, add: chunk ? chunk.add : 0, del: chunk ? chunk.del : 0,
                        html: '<p class="ws-doc__note">Loading…</p>', truncated: false });
                }
                this._activate(id);
                await this._readDiff(this.docs.find(d => d.id === id));
            },
            async _readDiff(doc) {
                if (!doc) return;
                try {
                    const d = await this._get(`/api/code/diff?path=${encodeURIComponent(doc.rel)}`);
                    const chunk = MuWorkspace.splitDiff(d.diff)[0];
                    doc.status = d.status;
                    doc.add = chunk ? chunk.add : 0;
                    doc.del = chunk ? chunk.del : 0;
                    doc.truncated = d.truncated;
                    doc.html = this._diffHtml(d.diff, doc.rel);
                } catch (e) {
                    if (e instanceof StaleReply) return;
                    doc.html = `<p class="ws-doc__note">${MuWorkspace.escapeHtml(e.message || String(e))}</p>`;
                }
            },

            // ── History ─────────────────────────────────────────────────
            // Rows keep the graph intact; a filter dims the commits that do not match.
            get commitRows() {
                const hits = new Set(MuWorkspace.filterCommits(this.commits, this.commitQuery).map(c => c.sha));
                return this.commits.map((c, i) => ({ ...c, row: this.graph.rows[i], dim: !hits.has(c.sha) }));
            },
            graphSvg(row) { return row ? MuWorkspace.rowSvg(row, this.graph.width, { height: 26 }) : ""; },
            loadHistory() {
                return this._once("loadHistory", () => this._guard(async () => {
                    const d = await this._get(`/api/code/log?limit=200&skip=${this.commits.length}`);
                    this.commits = this.commits.concat(d.commits);
                    this.graph = MuWorkspace.layoutGraph(this.commits);
                    this.moreCommits = d.commits.length === 200;
                }));
            },
            isOpenCommit(c) { const d = this.activeDoc; return !!(d && d.kind === "commit" && d.commit.sha === c.sha); },
            openCommit(c) {
                const id = `commit:${c.sha}`;
                if (this.docs.some(d => d.id === id)) { this._activate(id); return; }
                return this._guard(async () => {
                    const commit = await this._get(`/api/code/commit/${encodeURIComponent(c.sha)}`);
                    const files = MuWorkspace.splitDiff(commit.diff);
                    const html = files.length && window.WashDiff ? window.WashDiff.renderDiffHTML(commit.diff, {}) : this._diffHtml(commit.diff, "");
                    if (!this.docs.some(d => d.id === id)) {
                        this.docs.push({ id, kind: "commit", title: commit.short, commit, files, html,
                            max: Math.max(1, ...files.map(f => f.add + f.del)) });
                    }
                    this._activate(id);
                });
            },
            // From a hotspot's file history to the commit.
            showCommit(c) { return this.openCommit(c); },
            // Put a commit reference in the composer; the server expands it into the
            // commit's message, files and diff for the agent.
            askAbout(c) {
                const box = document.querySelector(".w-chat .w-composer__textarea");
                if (!box) return;
                const ref = MuWorkspace.commitRef(c);
                const lead = box.value && !/\s$/.test(box.value) ? " " : "";
                box.value = box.value ? `${box.value}${lead}${ref} ` : `What did we do in ${ref} ? `;
                box.dispatchEvent(new Event("input", { bubbles: true }));
                box.focus();
                box.setSelectionRange(box.value.length, box.value.length);
            },

            // ── Hotspots ────────────────────────────────────────────────
            get hotTree() { return this.churn ? MuWorkspace.buildTree(this.churn.files) : null; },
            get hotNode() { return this.hotTree ? MuWorkspace.nodeAt(this.hotTree, this.hotPath) : null; },
            get hotCrumbs() {
                const parts = this.hotPath ? this.hotPath.split("/") : [];
                return [{ name: "root", path: "" }].concat(parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") })));
            },
            // Treemap tiles in percent of the box: area = lines changed, colour = commits touching it.
            get hotTiles() {
                const node = this.hotNode, tree = this.hotTree;
                if (!node || !node.children) return [];
                const items = node.children.map(n => ({ ...n, value: n.churn }));
                return MuWorkspace.squarify(items, 0, 0, 100, 100).map(t => ({
                    ...t, heat: MuWorkspace.heat(t.commits, tree.commits), big: t.w * t.h > 60,
                }));
            },
            get hotRanked() { return this.churn ? this.churn.files.slice(0, 30) : []; },
            loadChurn() {
                return this._once("loadChurn", () => this._guard(async () => {
                    this.churn = await this._get(`/api/code/churn?days=${this.churnDays}`);
                    if (this.hotPath && MuWorkspace.nodeAt(this.hotTree, this.hotPath) === this.hotTree) this.hotPath = "";
                }));
            },
            setChurnDays(days) { this.churnDays = days; this.hotFile = null; return this.loadChurn(); },
            openHotspots({ reveal = true } = {}) {
                if (!this.docs.some(d => d.id === "hotspots")) this.docs.push({ id: "hotspots", kind: "hotspots", title: "Hotspots" });
                if (reveal || !this.activeId) this._activate("hotspots", { keepSidebar: !reveal });
            },
            openHot(node) {
                this.openHotspots();
                if (node.isDir) { this.hotPath = node.path; this.hotFile = null; return; }
                this.hotFile = node;
                return this._guard(async () => {
                    const d = await this._get(`/api/code/log?all=false&limit=50&path=${encodeURIComponent(node.path)}`);
                    this.fileLog = d.commits;
                });
            },

            // ── Editor ──────────────────────────────────────────────────
            _activate(id, { keepSidebar = false } = {}) {
                this.activeId = id;
                if (!keepSidebar) this.pane = "editor";
            },
            activate(id) { this._activate(id); },
            isDirty(doc) { return !!doc && doc.kind === "file" && doc.content !== doc.original; },
            get dirtyCount() { return this.docs.filter(d => this.isDirty(d)).length; },
            close(id, event) {
                const doc = this.docs.find(d => d.id === id);
                if (!doc) return;
                const drop = () => {
                    const i = this.docs.indexOf(doc);
                    this.docs.splice(i, 1);
                    if (this.activeId === id) {
                        const next = this.docs[Math.min(i, this.docs.length - 1)];
                        this.activeId = next ? next.id : "";
                    }
                    if (!this.docs.length) this.pane = "side";
                };
                if (this.isDirty(doc)) {
                    Alpine.store("confirm").ask(`Discard unsaved changes to ${doc.title}?`, event, drop, { danger: true });
                    return;
                }
                drop();
            },
            crumbs(doc) {
                if (!doc) return [];
                if (doc.kind === "commit") return ["History", doc.commit.short];
                if (doc.kind === "hotspots") return ["Hotspots"].concat(this.hotPath ? this.hotPath.split("/") : []);
                return MuWorkspace.breadcrumbs(doc.path, Alpine.store("files").roots.length ? Alpine.store("files").roots : (this.status ? [this.status.root] : []));
            },
            async openFile(path) {
                const id = `file:${path}`;
                const open = this.docs.find(d => d.id === id);
                if (open) { this._activate(id); return; }
                const lang = MuWorkspace.languageFor(path);
                const doc = { id, kind: "file", title: MuWorkspace.baseName(path), path, lang, content: "", original: "",
                    html: "", lines: 1, readOnly: false, why: "", mtime: null, line: 1, col: 1, loaded: false };
                this.docs.push(doc);
                this._activate(id);
                await this._readInto(this.docs.find(d => d.id === id));
            },
            async _readInto(doc) {
                try {
                    const d = await this._get(`/api/files/read?path=${encodeURIComponent(doc.path)}`);
                    doc.content = d.content || "";
                    doc.original = doc.content;
                    doc.readOnly = !!d.readonly;
                    doc.why = d.why || "";
                    doc.mtime = d.mtime ?? null;
                    doc.loaded = true;
                    this._paint(doc);
                } catch (e) {
                    if (e instanceof StaleReply) return;
                    Alpine.store("toast").show(e.message || String(e), "error");
                    this.close(doc.id);
                }
            },
            _paint(doc) {
                doc.html = MuWorkspace.highlightCode(doc.content, doc.lang, window.hljs) + "\n";
                doc.lines = MuWorkspace.lineCount(doc.content);
            },
            // Typing re-highlights once per frame, not once per key.
            edited(doc) {
                if (this._hlFrames[doc.id]) return;
                this._hlFrames[doc.id] = requestAnimationFrame(() => {
                    delete this._hlFrames[doc.id];
                    this._paint(doc);
                });
            },
            caret(doc, el) {
                if (!doc || !el) return;
                const pos = MuWorkspace.caretPosition(doc.content, el.selectionStart);
                doc.line = pos.line;
                doc.col = pos.col;
            },
            gutter(doc) {
                let out = "";
                for (let i = 1; i <= doc.lines; i++) out += i + "\n";
                return out;
            },
            async save(doc) {
                if (!doc || doc.kind !== "file" || doc.readOnly || !this.isDirty(doc)) return;
                const content = doc.content;
                try {
                    const r = await fetch("/api/files/save", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ path: doc.path, content, expected_mtime: doc.mtime }),
                    });
                    if (r.status === 409) {
                        Alpine.store("toast").show("File changed on disk — close and reopen it to see the new version.", "warn", 6000);
                        return;
                    }
                    const d = await r.json().catch(() => ({}));
                    if (!r.ok) { Alpine.store("toast").show(d.detail || `Save failed (${r.status})`, "error"); return; }
                    doc.original = content;
                    doc.mtime = d.mtime ?? doc.mtime;
                    Alpine.store("toast").show(`Saved ${doc.title}`, "success", 2000);
                    this.loadChanges();
                } catch (e) {
                    Alpine.store("toast").show(String(e), "error");
                }
            },
            // Explorer rows: any depth, with the language hue for the file icon.
            get treeRows() {
                const files = Alpine.store("files");
                return files.roots.map(root => ({
                    root,
                    rows: MuWorkspace.flattenTree(root.children, files.expanded).map(r => ({ ...r, hue: r.isDir ? null : MuWorkspace.fileHue(r.path) })),
                }));
            },
            treeClick(row) {
                const files = Alpine.store("files");
                files.selectedPath = row.path;
                if (row.isDir) files.expand(row.path);
                else this.openFile(row.path);
            },

            // ── Notes and board ─────────────────────────────────────────
            loadNotes() {
                return this._once("loadNotes", () => this._guard(async () => {
                    const d = await this._get("/api/code/notes");
                    this.notes = d.content;
                    this.notesSaved = d.content;
                    this.notesState = "";
                }));
            },
            notesChanged() {
                this.notesState = "saving";
                clearTimeout(this._notesTimer);
                this._notesTimer = setTimeout(() => this.saveNotes(), 600);
            },
            async saveNotes() {
                if (this.notes === this.notesSaved) { this.notesState = "saved"; return; }
                const content = this.notes;
                try {
                    await getJson("/api/code/notes", {
                        method: "PUT",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ content }),
                    });
                    this.notesSaved = content;
                    this.notesState = this.notes === content ? "saved" : "saving";
                } catch (e) {
                    this.notesState = "";
                    Alpine.store("toast").show(e.message, "error");
                }
            },
            loadBoard() {
                return this._once("loadBoard", () => this._guard(async () => { this.board = await this._get("/api/code/board"); }));
            },

            setZen(on) {
                this.zen = !!on;
                if (this.zen) {
                    Alpine.store("mode").setView("workspace");
                    Alpine.store("layout").setPanel(true);
                }
            },
            // Other views (debug suspects, …) open a file here.
            openFileInEditor(path) {
                Alpine.store("mode").setView("workspace");
                Alpine.store("layout").setPanel(true);
                return this.openFile(path);
            },
        });
    });
})(typeof window !== "undefined" ? window : globalThis);
