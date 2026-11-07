# MuCLI visualization style guide

MuCLI visualizations are explanatory surfaces embedded in a working
conversation. They should look native beside chat, not like a separately
branded dashboard.

The built-in `visualization-design` skill applies this contract automatically
for visualization, chart, graph, plot, dashboard, heatmap, timeline, diagram,
and data-story requests. This page is the implementation reference for people
adding or reviewing visualization code. For publishing, the tool contract, and
the security and theme boundaries, see [visualizations.md](visualizations.md).

## Design principles

1. **Answer one question.** Start from the decision or comparison, not a chart
   type. Split unrelated questions into aligned views.
2. **Data earns every pixel.** Remove decoration that does not improve reading,
   interaction, orientation, or provenance.
3. **Overview before detail.** Show the shape first, then selection, tooltip,
   drill-down, or an exact-value table. Dense graphs begin with a relevant
   neighbourhood, not every node.
4. **Be honest.** Scales, missingness, uncertainty, and denominators must be
   explicit. Visual intensity must reflect data intensity.
5. **Two equal themes.** Light and dark are both targets. A dark chart that goes
   low-contrast in light mode is unfinished.
6. **Interaction is optional.** The main conclusion and important values stay
   available without hover, animation, or a precise pointer.

## Choose the visual from the task

| User question | Preferred forms | Avoid |
| --- | --- | --- |
| How did it change? | line, step, horizon, small multiples | unordered bars, smoothed curves that imply false data |
| Which is larger? | sorted horizontal bars, dot plot | 3D bars, radial bars |
| How is it distributed? | histogram, strip, box/violin, ECDF | mean-only displays |
| Are variables related? | scatter, hexbin, faceted scatter | dual axes that imply correlation |
| What makes up the total? | stacked bars/area, compact table | many-slice pie/donut |
| When did state change? | annotated timeline, state band | unlabelled event dots |
| Where does volume flow? | Sankey/alluvial, flow map | Sankey for simple sequences |
| What is connected? | one-hop ego graph, adjacency matrix | default full-network hairball |
| Where is it happening? | proportional-symbol/choropleth map | map when location is incidental |
| How is context evolving? | aligned layer heatmap + total/delta trace | a single current-state square |

Prefer a number, sentence, or table whenever it is clearer than a chart.

## Data integrity

- State units, time zone, population, filters, aggregation, and freshness.
- Bars start at zero. A truncated continuous axis must show its domain clearly.
- Do not use two quantitative y-axes. Use aligned panels or normalized indices.
- Missing, unavailable, and zero are distinct states.
- Include sample size and uncertainty intervals where interpretation depends on
  them. Label forecasts, model outputs, interpolation, and inferred values.
- Sort by value for comparison and chronologically for time. Preserve meaningful
  domain ordering such as severity or lifecycle.
- Use position and length for the comparisons that matter most; area, angle,
  saturation, and animation are weaker encodings.
- Never use perspective or 3D volume to encode ordinary values.
- Provide an exact-value route: labels, an accessible table, download, or
  details.

## Composition

Use this order unless the visual is intentionally immersive:

1. short title;
2. one-sentence subtitle stating the measure and scope;
3. the primary visual;
4. an adjacent legend or direct labels;
5. a compact source/method/freshness note;
6. optional details or an exact-value table.

Use a single card frame. Nested panes are for genuinely independent views, not
decoration. Let whitespace and alignment do most of the grouping; add hairlines
only where spacing cannot.

## Scale

- Spacing: `4, 8, 12, 16, 24, 32, 48, 64px`.
- Type: `12, 14, 16, 20, 24, 32px`; body line-height `1.45–1.6`.
- Radius: 12px for controls, 16px for the outer frame, pill only for compact
  status or filter chips.
- Numerics: `font-variant-numeric: tabular-nums`.
- Borders: one neutral 1px hairline. Do not colour borders by series.
- Shadows: at most one soft neutral shadow for elevation.

## Colour

Colour comes from the Wash design system
([design/wash_design_guide.md](design/wash_design_guide.md) §1). Never hard-code
hex values or copy colours from screenshots: read the generated tokens.

- **Scaffolding is paper and ink.** Plot backgrounds are `--wash-surface` (or
  `--wash-sunken` for an inset strip); gridlines and axes are `--wash-hairline`;
  axis labels and captions are `--wash-ink-3`; values and titles are
  `--wash-ink` (`--wash-plum` only for a page-level display title).
- **Marks use the pigment step; text uses the ink step.** A pigment
  (`--wash-*-pigment`, `--wash-series-N`, `--wash-layer-*`) is for fills, lines,
  bars, and dots. A label coloured to match its series uses the matching `-ink`
  token (`--wash-layer-L5-ink`, `--wash-ok-ink`, …) so it clears 4.5:1. Never
  set text in a pigment.
- **Context layers L0–L5** always use `--wash-layer-L0`, `L1A`, `L1B`, `L2`,
  `L3`, `L4`, `L4B`, `L5` (plum, lagoon, meadow, lilac, sun, sky, rose,
  apricot), ordered deep/cool → live/warm, with direct `L0…` labels so colour
  is never the only key. Area charts fill at 60% opacity.
- **Categorical series** cycle `--wash-series-1` … `--wash-series-7` (lagoon,
  apricot, lilac, meadow, rose, sky, sun). Past seven series, group or facet
  instead of reusing hues. Pair colour with direct labels or a dash/shape
  encoding.
- **Semantic marks** use the semantic pigments only for their meaning:
  `--wash-ok-pigment` (passed, saved), `--wash-danger-pigment` (failed, error,
  over budget), `--wash-attention-pigment` (needs a decision),
  `--wash-caution-pigment` (warn band, soft threshold), `--wash-running-pigment`
  (in progress), `--wash-accent-pigment` (selection, the single highlighted
  series), `--wash-neutral-pigment` (idle, skipped, missing).
- **Ordered data** uses a monotonic ramp of one pigment (its `-wash` → pigment →
  `-ink`), never a rainbow. Diverging data uses two pigments around a meaningful
  neutral centre (for example lagoon ↔ rose for tokenizer drift).
- **Washes** (`--wash-*-wash`) are for bands, selected rows, and highlighted
  ranges behind marks, not for marks that must be read.

Canvas and WebGL cannot read `var()`. Resolve tokens with
`getComputedStyle(document.documentElement).getPropertyValue("--wash-…")` (or
`window.WASH.color(name)` on MuCLI pages) at draw time, and resolve again on
`mucli-theme-change`. Standalone artifacts use the `--mu-*` aliases from the
skill template, which map onto the same Paper and Dusk values.

## Surface

A chart lives in one calm card:

- `--wash-surface`, a 1px `--wash-hairline` border, `--wash-radius-lg`, and no
  shadow (elevation level 1);
- an eyebrow chip (`.w-eyebrow`) and a short title label the card; the subtitle
  states the measure in `--wash-ink-3`;
- inset strips (heat strips, sparklines) may sit on `--wash-sunken`;
- no glass on chart cards, no neon outlines, glows, bevels, or decorative
  gradients; backdrop blur is reserved for a sticky top bar over art;
- watercolour art never sits behind data, labels, or tables — only hero bands
  and empty states;
- no card-per-metric layout: use one stat strip (`.w-stats`) or a table when an
  aligned row is clearer.

Measure contrast against the real composited surface in both Paper and Dusk,
not against nominal token values.

## Theme contract

The artifact view injects a bootstrap before visualization code runs; see
[visualizations.md](visualizations.md#theme-contract) for the full contract.
In short:

- the client setting arrives as `?mucli_theme=light|dark` (the Wash names
  `paper|dusk` are accepted and mapped);
- `<html data-theme="…">` is set before content executes;
- `window.__MUCLI_THEME__` exposes the current value;
- `mucli-theme-change` fires with `{detail: {theme, wash}}` on live changes.

CSS and SVG use `[data-theme]` plus `--mu-*` variables. Canvas and WebGL resolve
the variables again on `mucli-theme-change` and redraw without losing filters,
zoom, or selection.

## Accessibility and input

- Body text and essential labels meet 4.5:1 contrast; large marks and text meet
  3:1.
- Focus indicators meet 3:1 against adjacent colours.
- Every pointer action has a keyboard equivalent. Prefer semantic buttons and
  inputs.
- Touch targets are at least 44×44px; mouse targets at least 32px.
- Tooltips are reachable by focus or tap and never hold the only copy of a
  critical value.
- Provide a text takeaway and an exact-value alternative for canvas/SVG content.
- Do not rely on colour alone for status or selection.
- Honour `prefers-reduced-motion`; stop nonessential transitions completely.

## Responsive and performance

Design at 320px first. Titles wrap; controls collapse or scroll intentionally;
legends move below the plot; labels thin by explicit priority; the document
never creates accidental horizontal page scroll.

Prefer SVG for modest, interactive mark counts. Use canvas for large dense
fields. Aggregate or bin before drawing thousands of overlapping marks that add
no information. Debounce resize, lazy-load details, and never run a permanent
animation loop on static data.

## Review checklist

- [ ] The title and subtitle state the question, measure, scope, and unit.
- [ ] The encoding matches the analytical task.
- [ ] Axes, baselines, aggregation, missingness, and uncertainty are honest.
- [ ] Important values remain available without hover.
- [ ] Light and dark modes were inspected, not assumed.
- [ ] The layout works at 320px and with large text.
- [ ] Keyboard, touch, focus, contrast, and reduced motion are supported.
- [ ] The visual sits in one quiet Wash card, uses tokens (no hex), and one
      primary accent.
- [ ] Data source, freshness, and transformations are traceable.
- [ ] The HTML is bounded, self-contained where practical, and secret-free.

Start new artifacts from
`mu/skills/visualization-design/assets/template.html` and replace its example
content without removing the theme, accessibility, or reduced-motion hooks.
