# Inline visualizations

The `publish_visualization` tool publishes an interactive HTML document into a
conversation. Each client renders the same artifact differently:

- **Web** — sandboxed iframe in the chat timeline.
- **Mobile** — sandboxed document in a native WebView card.
- **Terminal** — a compact Rich panel with a clickable browser link.

New visualizations should follow the built-in `visualization-design` skill and
the [visualization style guide](visualization_style_guide.md). The skill holds
the shared light/dark tokens and auto-expands for chart, graph, plot, heatmap,
timeline, diagram, dashboard, and visualization requests. Its reusable HTML
scaffold is at `mu/skills/visualization-design/assets/template.html`.

## Tool contract

Provide exactly one of `html` or `file_path`. Only `name` is required.

| Field | Required | Description |
| --- | --- | --- |
| `name` | Yes | File name, normally ending in `.html`. |
| `title` | No | Short title shown above the visualization. |
| `html` | One of | Complete UTF-8 HTML document. |
| `file_path` | One of | Existing HTML file in the current runtime. |
| `height` | No | Inline frame height in CSS pixels. Default 480, clamped to 180–1200. |

```json
{
  "name": "latency.html",
  "title": "Provider latency",
  "height": 520,
  "html": "<!doctype html>..."
}
```

HTML may use inline JavaScript or CDN-loaded charting libraries. Prefer a
self-contained document with its data embedded, so session playback does not
depend on temporary files or a separate server.

## Persistence in chat

A visualization descriptor carries a stable conversation-turn anchor. On a
normal reload the card returns at its exact publish-tool boundary. If history
compaction removes that tool metadata, the card falls back to the same stable
user turn, before the surviving final response. Page refresh, session reload,
and mobile history pagination all preserve the card in chat and in the
Artifacts panel.

## Security boundary

Documents are served from the session artifact registry and rendered with both
a response-level CSP sandbox and a client iframe sandbox. Scripts run, but
`allow-same-origin` is deliberately omitted. A document therefore cannot inspect
the parent chat, read Mu-CLI cookies or local storage, or call authenticated
same-origin APIs as the user.

External network access is allowed for chart libraries and public datasets. Do
not place secrets in visualization HTML or fetch private data from the embedded
page.

## Theme contract

Web appends the active `mucli-theme` setting to the artifact URL; mobile does
the same from `useTheme()`. The artifact response installs a sandbox-local
bootstrap that sets `data-theme` and `window.__MUCLI_THEME__` before the visual
runs, then dispatches `mucli-theme-change` on live updates.

- CSS and SVG should use the skill's `--mu-*` variables directly.
- Canvas and WebGL views should resolve those variables and redraw on the
  event, preserving zoom, filters, and selection.

## Container sessions

A container worker sends visualization bytes and metadata to the host over the
authenticated artifact control plane. The host writes the artifact to the
session registry and emits the same `artifact_created` event used by
non-container sessions, so web and mobile clients render it immediately.

Keep HTML self-contained. A `localhost` URL created inside the container refers
to the container itself and is not reachable from the browser; publish the
generated HTML file or inline HTML instead.

## Example

A minimal interactive graph needs no build step:

```html
<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1">
<script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
<div id="chart" style="width:100%;height:100vh"></div>
<script>
Plotly.newPlot('chart', [{x:[1,2,3], y:[2,5,3], type:'scatter'}], {
  margin: {t: 24, r: 20, b: 42, l: 48}
}, {responsive: true});
</script>
```
