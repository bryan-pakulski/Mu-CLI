// Wash theme controller (route_theme.js) — one implementation for every page,
// loaded by templates/_layout.html.
//
// Preference (localStorage `mucli-theme`): "system" | "paper" | "dusk".
// Legacy stored values "light"/"dark" are migrated on read (light → paper,
// dark → dusk). The resolved theme is written to html[data-theme] as
// "paper" or "dusk"; the pre-paint bootstrap in partials/theme_bootstrap.html
// does the same before first paint so there is no flash.
//
// Every change dispatches `mucli-theme-change` on window. For the
// visualization theme contract (documentation/visualization_style_guide.md)
// `detail.theme` keeps the legacy "light"/"dark" value; `detail.wash` carries
// "paper"/"dusk" and `detail.preference` the stored preference.
(function () {
    'use strict';
    var KEY = 'mucli-theme';
    var PREFS = ['system', 'paper', 'dusk'];
    var LEGACY = { light: 'paper', dark: 'dusk' };
    var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

    function normalize(value) {
        var v = String(value || '');
        if (LEGACY[v]) return LEGACY[v];
        return PREFS.indexOf(v) >= 0 ? v : 'system';
    }
    function readPreference() {
        try {
            var raw = localStorage.getItem(KEY);
            var pref = normalize(raw);
            if (raw && raw !== pref) localStorage.setItem(KEY, pref);
            return pref;
        } catch (_) { return 'system'; }
    }
    function resolve(pref) {
        if (pref === 'paper' || pref === 'dusk') return pref;
        return media && media.matches ? 'dusk' : 'paper';
    }
    function legacyName(wash) { return wash === 'dusk' ? 'dark' : 'light'; }
    function current() {
        var t = document.documentElement.getAttribute('data-theme');
        return (t === 'dusk' || t === 'dark') ? 'dusk' : 'paper';
    }

    var listeners = [];
    function apply(pref, opts) {
        var preference = normalize(pref);
        var wash = resolve(preference);
        var root = document.documentElement;
        root.setAttribute('data-theme', wash);
        root.setAttribute('data-theme-pref', preference);
        syncToggles(wash, preference);
        var detail = { theme: legacyName(wash), wash: wash, preference: preference };
        if (!(opts && opts.silent)) {
            listeners.slice().forEach(function (fn) { try { fn(detail); } catch (_) { /* keep notifying */ } });
            window.dispatchEvent(new CustomEvent('mucli-theme-change', { detail: detail }));
        }
        return detail;
    }
    function setPreference(pref) {
        var preference = normalize(pref);
        try { localStorage.setItem('mucli-theme', preference); } catch (_) { /* private mode */ }
        return apply(preference);
    }
    function toggle() {
        return setPreference(current() === 'dusk' ? 'paper' : 'dusk');
    }
    function syncToggles(wash, preference) {
        var next = wash === 'dusk' ? 'Paper' : 'Dusk';
        document.querySelectorAll('[data-route-theme]').forEach(function (button) {
            var label = 'Switch to ' + next + ' theme';
            button.setAttribute('aria-label', label);
            button.title = label;
            button.setAttribute('data-theme-current', wash);
        });
        document.querySelectorAll('[data-theme-select]').forEach(function (select) {
            if (select.value !== preference) select.value = preference;
        });
    }

    // Clicks are delegated so toggles rendered later (Alpine templates,
    // injected markup) work without re-binding.
    document.addEventListener('click', function (event) {
        var button = event.target.closest && event.target.closest('[data-route-theme]');
        if (button && !button.disabled) toggle();
    });
    document.addEventListener('change', function (event) {
        var select = event.target.closest && event.target.closest('[data-theme-select]');
        if (select) setPreference(select.value);
    });
    function bind() {
        syncToggles(current(), readPreference());
    }

    if (media) {
        var onSystem = function () { if (readPreference() === 'system') apply('system'); };
        if (media.addEventListener) media.addEventListener('change', onSystem);
        else if (media.addListener) media.addListener(onSystem);
    }
    window.addEventListener('storage', function (event) {
        if (event.key === KEY) apply(normalize(event.newValue));
    });

    window.MuTheme = {
        KEY: KEY,
        normalize: normalize,
        preference: readPreference,
        resolve: resolve,
        current: current,
        legacy: function () { return legacyName(current()); },
        legacyName: legacyName,
        set: setPreference,
        toggle: toggle,
        apply: apply,
        bind: bind,
        onChange: function (fn) { listeners.push(fn); },
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
    else bind();
})();

// "Reduce decoration" (G§6.2 rule 5) — one controller for every page.
// Preference (localStorage `mucli-decoration`): "reduced" | "full"; unset
// follows prefers-reduced-transparency. The resolved state is written to
// html[data-decoration="reduced"] (the pre-paint bootstrap does the same),
// and any `[data-decoration-toggle]` checkbox (the settings drawer switch)
// stays in sync.
(function () {
    'use strict';
    var KEY = 'mucli-decoration';
    var media = window.matchMedia ? window.matchMedia('(prefers-reduced-transparency: reduce)') : null;

    function preference() {
        try {
            var raw = localStorage.getItem(KEY);
            return raw === 'reduced' || raw === 'full' ? raw : 'system';
        } catch (_) { return 'system'; }
    }
    function reduced(pref) {
        if (pref === 'reduced') return true;
        if (pref === 'full') return false;
        return !!(media && media.matches);
    }
    function apply(pref) {
        var on = reduced(pref || preference());
        var root = document.documentElement;
        if (on) root.setAttribute('data-decoration', 'reduced');
        else root.removeAttribute('data-decoration');
        document.querySelectorAll('[data-decoration-toggle]').forEach(function (input) {
            input.checked = on;
            input.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        window.dispatchEvent(new CustomEvent('mucli-decoration-change', { detail: { reduced: on, preference: pref || preference() } }));
        return on;
    }
    function set(value) {
        var pref = value === true || value === 'reduced' ? 'reduced' : 'full';
        try { localStorage.setItem(KEY, pref); } catch (_) { /* private mode */ }
        return apply(pref);
    }

    document.addEventListener('change', function (event) {
        var input = event.target.closest && event.target.closest('[data-decoration-toggle]');
        if (input) set(!!input.checked);
    });
    if (media) {
        var onSystem = function () { if (preference() === 'system') apply('system'); };
        if (media.addEventListener) media.addEventListener('change', onSystem);
        else if (media.addListener) media.addListener(onSystem);
    }
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(); });

    window.MuDecoration = { KEY: KEY, preference: preference, reduced: function () { return reduced(preference()); }, set: set, apply: apply };

    // Alpine renders the drawer switch after this script; sync once it exists.
    function sync() { apply(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', sync);
    else sync();
    document.addEventListener('alpine:initialized', sync);
})();

// Palette (Mu revision 2) — one controller for every page and the shell.
// Preference (localStorage `mucli-palette`): "wash" (the default: watercolour Paper /
// Dusk) | "darcula" | "one" | "material" | "tokyo". Any other value reads as wash.
// Applied as html[data-palette] (removed for wash; the pre-paint bootstrap does the
// same) and combined with html[data-theme] for light or dark: every palette has both.
// Controls: any [data-palette-choice="<name>"] button (aria-pressed is kept in sync).
// A change dispatches `mucli-palette-change` and `mucli-theme-change` (charts redraw
// from the tokens on the latter).
(function () {
    'use strict';
    var KEY = 'mucli-palette';
    var NAMES = ['wash', 'darcula', 'one', 'material', 'tokyo'];
    function normalize(value) { return NAMES.indexOf(String(value || '')) >= 0 ? String(value) : 'wash'; }
    function preference() {
        try { return normalize(localStorage.getItem(KEY)); } catch (_) { return 'wash'; }
    }
    function apply(pref, opts) {
        var name = normalize(pref || preference());
        var root = document.documentElement;
        if (name === 'wash') root.removeAttribute('data-palette');
        else root.setAttribute('data-palette', name);
        document.querySelectorAll('[data-palette-choice]').forEach(function (button) {
            button.setAttribute('aria-pressed', button.getAttribute('data-palette-choice') === name ? 'true' : 'false');
        });
        if (!(opts && opts.silent)) {
            window.dispatchEvent(new CustomEvent('mucli-palette-change', { detail: { palette: name } }));
            if (window.MuTheme) {
                var wash = window.MuTheme.current();
                window.dispatchEvent(new CustomEvent('mucli-theme-change', {
                    detail: { theme: window.MuTheme.legacyName(wash), wash: wash, preference: window.MuTheme.preference(), palette: name },
                }));
            }
        }
        return name;
    }
    function set(value) {
        var name = normalize(value);
        try { localStorage.setItem(KEY, name); } catch (_) { /* private mode */ }
        return apply(name);
    }
    document.addEventListener('click', function (event) {
        var button = event.target.closest && event.target.closest('[data-palette-choice]');
        if (button && !button.disabled) set(button.getAttribute('data-palette-choice'));
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(event.newValue); });
    window.MuPalette = { KEY: KEY, NAMES: NAMES, preference: preference, current: function () { return normalize(document.documentElement.getAttribute('data-palette')); }, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(null, { silent: true }); });
    else apply(null, { silent: true });
})();

// Scenery (Wash theme only) — Settings → Appearance → Scenery.
// Preference (localStorage `mucli-scenery`): "classic" (the default: a flat ground, and each destination keeps its
// own scene and accent) or a pack from tokens.json scenery (desert, forest, ocean, space…), which
// paints every destination with its watercolour and recolours the accent. Applied as
// html[data-scenery] (removed for classic; the pre-paint bootstrap does the same); tokens.css does
// the rest, and flat palettes ignore it. Pack names come from the bootstrap (window.MU_SCENERY) or
// wash_tokens.js. Controls: any [data-scenery-choice="<name>"] button (aria-pressed kept in sync);
// [data-scenery-setting] blocks are disabled while a flat palette is chosen.
(function () {
    'use strict';
    var KEY = 'mucli-scenery';
    function packs() {
        if (Array.isArray(window.MU_SCENERY)) return window.MU_SCENERY;
        var all = window.WASH && window.WASH.scenery ? Object.keys(window.WASH.scenery) : [];
        return all.filter(function (name) { return name !== 'classic'; });
    }
    function normalize(value) { return packs().indexOf(String(value || '')) >= 0 ? String(value) : 'classic'; }
    function preference() {
        try { return normalize(localStorage.getItem(KEY)); } catch (_) { return 'classic'; }
    }
    function syncControls(name) {
        var flat = !!document.documentElement.getAttribute('data-palette');
        document.querySelectorAll('[data-scenery-choice]').forEach(function (button) {
            button.setAttribute('aria-pressed', button.getAttribute('data-scenery-choice') === name ? 'true' : 'false');
        });
        document.querySelectorAll('[data-scenery-setting]').forEach(function (box) {
            if (flat) box.setAttribute('data-disabled', ''); else box.removeAttribute('data-disabled');
            box.querySelectorAll('[data-scenery-choice]').forEach(function (button) { button.disabled = flat; });
        });
    }
    function apply(pref, opts) {
        var name = normalize(pref || preference());
        var root = document.documentElement;
        if (name === 'classic') root.removeAttribute('data-scenery');
        else root.setAttribute('data-scenery', name);
        syncControls(name);
        if (!(opts && opts.silent)) {
            window.dispatchEvent(new CustomEvent('mucli-scenery-change', { detail: { scenery: name } }));
            if (window.MuTheme) {
                var wash = window.MuTheme.current();
                window.dispatchEvent(new CustomEvent('mucli-theme-change', {
                    detail: { theme: window.MuTheme.legacyName(wash), wash: wash, preference: window.MuTheme.preference(), scenery: name },
                }));
            }
        }
        return name;
    }
    function set(value) {
        var name = normalize(value);
        try { localStorage.setItem(KEY, name); } catch (_) { /* private mode */ }
        return apply(name);
    }
    document.addEventListener('click', function (event) {
        var button = event.target.closest && event.target.closest('[data-scenery-choice]');
        if (button && !button.disabled) set(button.getAttribute('data-scenery-choice'));
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(event.newValue, { silent: true }); });
    window.addEventListener('mucli-palette-change', function () { syncControls(normalize(document.documentElement.getAttribute('data-scenery'))); });
    window.MuScenery = { KEY: KEY, packs: packs, preference: preference, current: function () { return normalize(document.documentElement.getAttribute('data-scenery')); }, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(null, { silent: true }); });
    else apply(null, { silent: true });
})();

// Accent — Settings → Appearance → Accent.
// Preference (localStorage `mucli-accent`): "auto" (the default: each destination, or the scenery
// pack, keeps its own accent) or a tokens.json accent, which recolours the accent everywhere, in
// every theme and palette. Applied as html[data-accent] (removed for auto; the pre-paint bootstrap
// does the same); tokens.css does the rest. Names come from the bootstrap (window.MU_ACCENTS) or
// wash_tokens.js. Controls: any [data-accent-choice="<name>"] button (aria-pressed kept in sync).
(function () {
    'use strict';
    var KEY = 'mucli-accent';
    function names() {
        if (Array.isArray(window.MU_ACCENTS)) return window.MU_ACCENTS;
        return window.WASH && Array.isArray(window.WASH.accents) ? window.WASH.accents.map(function (a) { return a.name; }) : [];
    }
    function normalize(value) { return names().indexOf(String(value || '')) >= 0 ? String(value) : 'auto'; }
    function preference() {
        try { return normalize(localStorage.getItem(KEY)); } catch (_) { return 'auto'; }
    }
    function syncControls(name) {
        document.querySelectorAll('[data-accent-choice]').forEach(function (button) {
            button.setAttribute('aria-pressed', button.getAttribute('data-accent-choice') === name ? 'true' : 'false');
        });
    }
    function apply(pref, opts) {
        var name = normalize(pref || preference());
        var root = document.documentElement;
        if (name === 'auto') root.removeAttribute('data-accent');
        else root.setAttribute('data-accent', name);
        syncControls(name);
        if (!(opts && opts.silent)) window.dispatchEvent(new CustomEvent('mucli-accent-change', { detail: { accent: name } }));
        return name;
    }
    function set(value) {
        var name = normalize(value);
        try { localStorage.setItem(KEY, name); } catch (_) { /* private mode */ }
        return apply(name);
    }
    document.addEventListener('click', function (event) {
        var button = event.target.closest && event.target.closest('[data-accent-choice]');
        if (button && !button.disabled) set(button.getAttribute('data-accent-choice'));
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(event.newValue, { silent: true }); });
    window.MuAccent = { KEY: KEY, names: names, preference: preference, current: function () { return normalize(document.documentElement.getAttribute('data-accent')); }, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(null, { silent: true }); });
    else apply(null, { silent: true });
})();

// Glass (Mu revision 2; Wash theme only) — Settings → Appearance → Glass.
// Preference (localStorage `mucli-glass`): 0–100, default 60. Applied as the CSS
// variable --mu-glass (0–1) and html[data-glass] when above 0 (the pre-paint
// bootstrap does the same); patterns/shell.css turns the leaf to frosted glass
// only when no other palette is chosen and decoration isn't reduced.
// Controls: any input[data-glass-range]; output[data-glass-value] shows the value.
(function () {
    'use strict';
    var KEY = 'mucli-glass';
    var DEFAULT = 60;
    function clamp(value) {
        var n = parseInt(value, 10);
        if (isNaN(n)) return DEFAULT;
        return Math.max(0, Math.min(100, Math.round(n / 5) * 5));
    }
    function preference() {
        try { var raw = localStorage.getItem(KEY); return raw == null ? DEFAULT : clamp(raw); } catch (_) { return DEFAULT; }
    }
    function apply(value, opts) {
        var v = clamp(value == null ? preference() : value);
        var root = document.documentElement;
        root.style.setProperty('--mu-glass', String(v / 100));
        if (v > 0) root.setAttribute('data-glass', ''); else root.removeAttribute('data-glass');
        document.querySelectorAll('[data-glass-range]').forEach(function (input) { if (String(input.value) !== String(v)) input.value = v; input.style.setProperty('--w-fill', v + '%'); });
        document.querySelectorAll('[data-glass-value]').forEach(function (out) { out.textContent = v ? v + '%' : 'Off'; });
        if (!(opts && opts.silent)) window.dispatchEvent(new CustomEvent('mucli-glass-change', { detail: { glass: v } }));
        return v;
    }
    function set(value) {
        var v = clamp(value);
        try { localStorage.setItem(KEY, String(v)); } catch (_) { /* private mode */ }
        return apply(v);
    }
    document.addEventListener('input', function (event) {
        var input = event.target.closest && event.target.closest('[data-glass-range]');
        if (input) set(input.value);
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(event.newValue == null ? DEFAULT : event.newValue); });
    window.MuGlass = { KEY: KEY, DEFAULT: DEFAULT, preference: preference, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(null, { silent: true }); });
    else apply(null, { silent: true });
})();

// Glass blur (Wash theme only) — Settings → Appearance → Blur, beside Glass.
// Preference (localStorage `mucli-glass-blur`): 0–100, default 60 → --mu-blur (0–1);
// patterns/shell.css scales the leaf's backdrop blur (up to 40px) and the frosted bars by it.
// Controls: input[data-blur-range]; output[data-blur-value].
(function () {
    'use strict';
    var KEY = 'mucli-glass-blur';
    var DEFAULT = 60;
    function clamp(value) {
        var n = parseInt(value, 10);
        if (isNaN(n)) return DEFAULT;
        return Math.max(0, Math.min(100, Math.round(n / 5) * 5));
    }
    function preference() {
        try { var raw = localStorage.getItem(KEY); return raw == null ? DEFAULT : clamp(raw); } catch (_) { return DEFAULT; }
    }
    function apply(value, opts) {
        var v = clamp(value == null ? preference() : value);
        document.documentElement.style.setProperty('--mu-blur', String(v / 100));
        document.querySelectorAll('[data-blur-range]').forEach(function (input) { if (String(input.value) !== String(v)) input.value = v; input.style.setProperty('--w-fill', v + '%'); });
        document.querySelectorAll('[data-blur-value]').forEach(function (out) { out.textContent = v ? v + '%' : 'Off'; });
        if (!(opts && opts.silent)) window.dispatchEvent(new CustomEvent('mucli-glass-change', { detail: { blur: v } }));
        return v;
    }
    function set(value) {
        var v = clamp(value);
        try { localStorage.setItem(KEY, String(v)); } catch (_) { /* private mode */ }
        return apply(v);
    }
    document.addEventListener('input', function (event) {
        var input = event.target.closest && event.target.closest('[data-blur-range]');
        if (input) set(input.value);
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(event.newValue == null ? DEFAULT : event.newValue); });
    window.MuGlassBlur = { KEY: KEY, DEFAULT: DEFAULT, preference: preference, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(null, { silent: true }); });
    else apply(null, { silent: true });
})();

// Background colour (Wash theme only) — Settings → Appearance → Background.
// Preference (localStorage `mucli-base`): {paper?, dusk?} of {hex, vars}. The chosen colour
// becomes the canvas; surfaces and hairlines are shaded from it. The variables are stored so
// the pre-paint bootstrap only has to copy them. A colour too dark for Light, or too light for
// Dark, is pulled back until text stays readable.
// Controls: input[data-base-color="paper|dusk"]; button[data-base-reset="paper|dusk"].
(function () {
    'use strict';
    var KEY = 'mucli-base';
    var VARS = ['--wash-canvas', '--wash-surface', '--wash-sunken', '--wash-raised', '--wash-hairline', '--wash-hairline-strong'];
    // Each shade is [white or black, percent] mixed into the base, in VARS order after canvas.
    var SHADES = {
        paper: [['white', 70], ['black', 3], ['white', 90], ['black', 8], ['black', 15]],
        dusk: [['white', 3], ['black', 20], ['white', 8], ['white', 12], ['white', 21]],
    };
    function channels(hex) { return [1, 3, 5].map(function (i) { return parseInt(hex.slice(i, i + 2), 16); }); }
    function luminance(rgb) {
        var c = rgb.map(function (v) { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    }
    function readable(theme, hex) {
        var rgb = channels(hex);
        var toward = theme === 'paper' ? 255 : 0;
        while (theme === 'paper' ? luminance(rgb) < 0.78 : luminance(rgb) > 0.035) {
            rgb = rgb.map(function (v) { return Math.round(v + (toward - v) * 0.08 + (toward ? 0.4 : -0.4)); });
        }
        return '#' + rgb.map(function (v) { return Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0'); }).join('');
    }
    function saved() {
        try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (_) { return {}; }
    }
    function standard(theme) { return window.WASH.themes[theme].canvas.toLowerCase(); }
    function apply() {
        var root = document.documentElement;
        var theme = window.MuTheme.current();
        var choice = root.getAttribute('data-palette') ? null : saved()[theme];
        VARS.forEach(function (name) {
            if (choice) root.style.setProperty(name, choice.vars[name]);
            else root.style.removeProperty(name);
        });
        document.querySelectorAll('[data-base-color]').forEach(function (input) {
            var side = input.getAttribute('data-base-color');
            var mine = saved()[side];
            if (window.WASH) input.value = mine ? mine.hex : standard(side);
        });
    }
    function set(theme, value) {
        var all = saved();
        if (value) {
            var hex = readable(theme, value);
            var vars = { '--wash-canvas': hex };
            SHADES[theme].forEach(function (shade, i) {
                vars[VARS[i + 1]] = 'color-mix(in srgb, ' + hex + ', ' + shade[0] + ' ' + shade[1] + '%)';
            });
            all[theme] = { hex: hex, vars: vars };
        } else delete all[theme];
        try { localStorage.setItem(KEY, JSON.stringify(all)); } catch (_) { /* private mode */ }
        apply();
    }
    document.addEventListener('change', function (event) {
        var input = event.target.closest && event.target.closest('[data-base-color]');
        if (input) set(input.getAttribute('data-base-color'), input.value);
    });
    document.addEventListener('click', function (event) {
        var reset = event.target.closest && event.target.closest('[data-base-reset]');
        if (reset) set(reset.getAttribute('data-base-reset'), null);
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(); });
    window.addEventListener('mucli-theme-change', apply);
    window.MuBase = { KEY: KEY, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);
    else apply();
})();

// Text size — Settings → Appearance → Text size (every theme). Preference (localStorage
// `mucli-text-scale`): percent of the design, 85–120 in steps of 5 (tokens.json
// density.text_scale), default 100. Applied as --mu-scale on <html> (the pre-paint bootstrap
// does the same); tokens.css multiplies type, line heights, spacing and control sizes by it, so
// a smaller size packs more on screen and keeps its proportions. Controls:
// input[data-text-scale-range]; output[data-text-scale-value].
(function () {
    'use strict';
    var KEY = 'mucli-text-scale';
    var MIN = 85, MAX = 120, STEP = 5, DEFAULT = 100;
    function clamp(value) {
        var n = parseInt(value, 10);
        if (isNaN(n)) return DEFAULT;
        return Math.max(MIN, Math.min(MAX, Math.round(n / STEP) * STEP));
    }
    function preference() {
        try { var raw = localStorage.getItem(KEY); return raw == null ? DEFAULT : clamp(raw); } catch (_) { return DEFAULT; }
    }
    function apply(value, opts) {
        var v = clamp(value == null ? preference() : value);
        var root = document.documentElement;
        if (v === DEFAULT) root.style.removeProperty('--mu-scale');
        else root.style.setProperty('--mu-scale', String(v / 100));
        document.querySelectorAll('[data-text-scale-range]').forEach(function (input) {
            if (String(input.value) !== String(v)) input.value = v;
            input.style.setProperty('--w-fill', ((v - MIN) / (MAX - MIN) * 100) + '%');
        });
        document.querySelectorAll('[data-text-scale-value]').forEach(function (out) { out.textContent = v + '%'; });
        if (!(opts && opts.silent)) window.dispatchEvent(new CustomEvent('mucli-text-scale-change', { detail: { textScale: v } }));
        return v;
    }
    function set(value) {
        var v = clamp(value);
        try { localStorage.setItem(KEY, String(v)); } catch (_) { /* private mode */ }
        return apply(v);
    }
    document.addEventListener('input', function (event) {
        var input = event.target.closest && event.target.closest('[data-text-scale-range]');
        if (input) set(input.value);
    });
    document.addEventListener('click', function (event) {
        var reset = event.target.closest && event.target.closest('[data-text-scale-reset]');
        if (reset) set(DEFAULT);
    });
    window.addEventListener('storage', function (event) { if (event.key === KEY) apply(event.newValue == null ? DEFAULT : event.newValue); });
    window.MuTextScale = { KEY: KEY, MIN: MIN, MAX: MAX, STEP: STEP, DEFAULT: DEFAULT, preference: preference, set: set, apply: apply };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { apply(null, { silent: true }); });
    else apply(null, { silent: true });
})();
