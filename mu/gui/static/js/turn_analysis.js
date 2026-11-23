// Context map → Turns: which model ran each turn, how full its context got, and what it cost
// (GET /api/memory/turns, mu/session/turn_analysis.py). Two aligned SVG panels share the x axis
// (turn number): peak context use (% of the window) on top, cost below; both coloured by the
// turn's main model. Turns recorded before model/context tracking show cost only, never a fake 0%.
(function (root) {
    'use strict';

    var SERIES = 7;

    function esc(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function usd(v) {
        v = Number(v) || 0;
        return v >= 1 ? '$' + v.toFixed(2) : '$' + v.toFixed(v >= 0.01 ? 3 : 4);
    }

    function tokens(n) {
        n = Number(n) || 0;
        if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
        if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
        return String(n);
    }

    // Model → series colour, in the order of the per-model totals (costliest first).
    function palette(models) {
        var out = {};
        (models || []).forEach(function (m, i) { out[m.model] = 'var(--wash-series-' + ((i % SERIES) + 1) + ')'; });
        return out;
    }

    function colourFor(colours, model) {
        return (model && colours[model]) || 'var(--wash-ink-3)';
    }

    function describe(t) {
        var parts = ['Turn ' + t.n, t.model || 'model not recorded', usd(t.cost)];
        parts.push(t.context_pct == null ? 'context not recorded'
            : t.context_pct.toFixed(0) + '% context (' + tokens(t.context_tokens) + ' of ' + tokens(t.context_limit) + ')');
        if (t.tool_calls) parts.push(t.tool_calls + ' tool call' + (t.tool_calls === 1 ? '' : 's'));
        return parts.join(' · ');
    }

    function chart(data, width) {
        var turns = data.turns || [];
        var colours = palette(data.models);
        var padL = 44, padR = 8, gap = 18, ctxH = 96, costH = 72, axisH = 18;
        var plotW = Math.max(80, width - padL - padR);
        var step = plotW / Math.max(1, turns.length);
        var barW = Math.max(1, Math.min(18, step * 0.72));
        var maxCost = turns.reduce(function (m, t) { return Math.max(m, t.cost || 0); }, 0) || 1;
        var ctxTop = 4, costTop = ctxTop + ctxH + gap, height = costTop + costH + axisH;
        var x = function (i) { return padL + step * i + (step - barW) / 2; };
        var svg = [];
        svg.push('<svg class="turn-chart__svg" viewBox="0 0 ' + width + ' ' + height + '" width="' + width + '" height="' + height
            + '" role="group" aria-label="Context use and cost per turn">');
        // Gridlines and axis labels: context 0 / 50 / 100 %, cost 0 / max.
        [0, 50, 100].forEach(function (p) {
            var y = ctxTop + ctxH - ctxH * p / 100;
            svg.push('<line class="turn-chart__grid" x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y + '" y2="' + y + '"/>');
            svg.push('<text class="turn-chart__tick" x="' + (padL - 6) + '" y="' + (y + 3) + '" text-anchor="end">' + p + '%</text>');
        });
        [[0, '$0'], [1, usd(maxCost)]].forEach(function (row) {
            var y = costTop + costH - costH * row[0];
            svg.push('<line class="turn-chart__grid" x1="' + padL + '" x2="' + (width - padR) + '" y1="' + y + '" y2="' + y + '"/>');
            svg.push('<text class="turn-chart__tick" x="' + (padL - 6) + '" y="' + (y + 3) + '" text-anchor="end">' + esc(row[1]) + '</text>');
        });
        svg.push('<text class="turn-chart__panel" x="' + padL + '" y="' + (ctxTop + 10) + '">Peak context</text>');
        svg.push('<text class="turn-chart__panel" x="' + padL + '" y="' + (costTop + 10) + '">Cost</text>');
        turns.forEach(function (t, i) {
            var colour = colourFor(colours, t.model);
            var label = esc(describe(t));
            svg.push('<g class="turn-chart__turn" tabindex="0" data-turn="' + t.n + '" aria-label="' + label + '"><title>' + label + '</title>');
            if (t.context_pct == null) {
                // Missing, not zero: a hollow tick at the baseline.
                svg.push('<rect class="turn-chart__missing" x="' + x(i) + '" y="' + (ctxTop + ctxH - 3) + '" width="' + barW + '" height="3"/>');
            } else {
                var h = Math.max(1, ctxH * Math.min(100, t.context_pct) / 100);
                svg.push('<rect x="' + x(i) + '" y="' + (ctxTop + ctxH - h) + '" width="' + barW + '" height="' + h + '" fill="' + colour + '"/>');
            }
            var ch = (t.cost || 0) > 0 ? Math.max(1, costH * t.cost / maxCost) : 0;
            if (ch) svg.push('<rect x="' + x(i) + '" y="' + (costTop + costH - ch) + '" width="' + barW + '" height="' + ch + '" fill="' + colour + '"/>');
            // Wide invisible hit area so thin bars stay easy to touch.
            svg.push('<rect class="turn-chart__hit" x="' + (padL + step * i) + '" y="' + ctxTop + '" width="' + step + '" height="' + (costTop + costH - ctxTop) + '"/>');
            svg.push('</g>');
        });
        var first = turns.length ? turns[0].n : 0, last = turns.length ? turns[turns.length - 1].n : 0;
        svg.push('<text class="turn-chart__tick" x="' + padL + '" y="' + (height - 4) + '">Turn ' + first + '</text>');
        svg.push('<text class="turn-chart__tick" x="' + (width - padR) + '" y="' + (height - 4) + '" text-anchor="end">Turn ' + last + '</text>');
        svg.push('</svg>');
        return svg.join('');
    }

    function legend(data) {
        var colours = palette(data.models);
        var rows = (data.models || []).map(function (m) {
            var ctx = m.avg_context_pct == null ? '' : ' · avg ' + m.avg_context_pct.toFixed(0) + '% context';
            return '<li class="turn-chart__key"><i style="background:' + colours[m.model] + '" aria-hidden="true"></i>'
                + '<span class="turn-chart__model">' + esc(m.model) + '</span>'
                + '<span class="turn-chart__meta">' + m.turns + ' turn' + (m.turns === 1 ? '' : 's') + ' · ' + usd(m.cost)
                + ' · ' + usd(m.avg_cost) + '/turn' + ctx + '</span></li>';
        });
        return rows.length ? '<ul class="turn-chart__legend" aria-label="Models">' + rows.join('') + '</ul>' : '';
    }

    function table(data) {
        var rows = (data.turns || []).slice().reverse().map(function (t) {
            return '<tr><td>' + t.n + '</td><td>' + esc(t.model || '—') + '</td><td>'
                + (t.context_pct == null ? '—' : t.context_pct.toFixed(0) + '%') + '</td><td>' + usd(t.cost) + '</td><td>'
                + t.tool_calls + '</td><td class="turn-chart__preview">' + esc(t.preview) + '</td></tr>';
        });
        return '<details class="turn-chart__table"><summary>All turns</summary><table><thead><tr><th>Turn</th><th>Model</th>'
            + '<th>Context</th><th>Cost</th><th>Tools</th><th>Message</th></tr></thead><tbody>' + rows.join('') + '</tbody></table></details>';
    }

    function render(el, data) {
        if (!el) return;
        if (!data || !(data.turns || []).length) {
            el.innerHTML = '<p class="turn-chart__empty">No finished turns yet. Each turn adds its model, context use and cost here.</p>';
            return;
        }
        var width = Math.max(280, Math.floor(el.clientWidth || 640));
        var totals = data.totals || {};
        var insights = (data.insights || []).map(function (i) {
            return '<li data-kind="' + esc(i.kind) + '">' + esc(i.text) + '</li>';
        }).join('');
        el.innerHTML = '<p class="turn-chart__summary">' + totals.turns + ' turn' + (totals.turns === 1 ? '' : 's')
            + (totals.all_turns > totals.turns ? ' (latest of ' + totals.all_turns + ')' : '') + ' · ' + usd(totals.cost) + '</p>'
            + (insights ? '<ul class="turn-chart__insights" aria-label="Insights">' + insights + '</ul>' : '')
            + chart(data, width) + '<p class="turn-chart__detail" aria-live="polite"></p>' + legend(data) + table(data);
        var detail = el.querySelector('.turn-chart__detail');
        var show = function (event) {
            var g = event.target.closest && event.target.closest('.turn-chart__turn');
            if (!g) return;
            el.querySelectorAll('.turn-chart__turn[data-selected]').forEach(function (n) { n.removeAttribute('data-selected'); });
            g.setAttribute('data-selected', '');
            detail.textContent = g.getAttribute('aria-label');
        };
        ['focusin', 'click', 'mouseover'].forEach(function (type) { el.addEventListener(type, show); });
        var latest = el.querySelector('.turn-chart__turn:last-of-type');
        if (latest) detail.textContent = latest.getAttribute('aria-label');
    }

    root.MuTurnChart = { render: render, describe: describe };
})(typeof window !== 'undefined' ? window : globalThis);
