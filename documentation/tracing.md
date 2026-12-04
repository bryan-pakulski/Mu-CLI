# Run tracing and the Trace Analyzer

Mu-CLI writes a per-run JSONL trace of every agent-loop iteration and serves a
full-page Trace Analyzer dashboard to visualize it. The trace records, per
iteration, the real prompt token count the provider reports against the
harness's own `cl100k_base` estimate, every compaction pass, every corrective
nudge, every tool call (with latency and cache hits), sub-agent state, and
memory counts.

Tracing is defensive: a trace failure can never break the agent loop.

## Files and location

Traces live under `MUCLI_HOME/trace/` (default `~/.mucli/trace/`), one file
per **run**:

```
~/.mucli/trace/<session>_run_<hex12>.jsonl
```

A run is one process's worth of turns; a session spans many runs. The run id is
generated lazily on first emit and is not persisted into `session.json`. Each
file is self-contained — iteration records carry truncated message previews, so
the dashboard renders the conversation alongside the metrics without joining
`session.json`.

## Enabling and disabling

Tracing is on by default. Disable it with:

```
/set trace_enabled false
```

When disabled, no trace file is written and no emitter is cached on the session.
Set it back to `true` (or unset it) to resume on the next turn.

## CLI

| Flag | Description |
| --- | --- |
| `mucli --trace` | Launch the GUI and open the Trace Analyzer at `/trace`. |
| `mucli --trace-analyze <file>` | Print a terminal summary of a trace file and exit (no GUI). |

The headless analyzer is a thin wrapper over the same parser the dashboard
uses, so the numbers match:

```
mucli --trace-analyze ~/.mucli/trace/myrun_run_abc123.jsonl
```

## The dashboard

Open it from the GUI's **tools** dropdown → **Trace Analyzer** (opens `/trace`
in a new tab), or with `mucli --trace`. It renders thirteen sections, all drawn
on custom `<canvas>` (no charting library):

1. **Run picker** — runs listed by session, model, mode, iters, and status.
2. **Overview cards** — total iters, tokens and cost, compaction count by type,
   mechanical-fallback count, nudge count and how many broke the loop,
   sub-agent iters, peak context, peak and mean drift, outcome status.
3. **Context growth** — `total_est` (the `cl100k_base` estimate) against
   `prompt_tokens_actual` (the provider's real prompt size) per iteration, with
   a context-limit reference line and compaction markers. Toggle the stacked
   L0–L5 breakdown.
4. **Request context attribution** — stacked system, user, assistant,
   tool-call, tool-result, file/image, other, and tool-schema token estimates.
   A ranked table names the component and message part behind each large jump.
5. **Tokenizer drift** — `drift_pct` per iteration, with a ±15% warn band.
6. **Compaction timeline** — kind, tokens saved, summarizer mode (`llm` vs
   `mechanical`), `keep_recent`, budget. Click a row to jump to that iteration.
7. **Tool histogram** — per tool: count, success/error split, average latency,
   cache-hit rate. Click a tool for its per-iteration latency series.
8. **Read-state / redundant reads** — a heatmap of read paths against
   iterations; re-reads with no intervening write are flagged red.
9. **Nudge timeline and efficacy** — each nudge on the iteration axis by kind,
   with whether a materially different action (a write or a novel tool call)
   followed within 3 iterations.
10. **Subagent timeline** — active children per iteration with stuck/stall
    flags.
11. **Memory and scratchpad counts** — per iteration.
12. **Token breakdown** — in / out / cached / reasoning per iteration.
13. **Conversation view** — iter-aligned message previews. Click any iteration
    in any chart or table to scroll here and highlight it.

The dashboard is post-hoc analysis of completed runs.

## JSONL record schema

Line 1 is a header; each later line is an event keyed by `type`.

### `run_start` (one per run)
```jsonc
{ "type": "run_start", "run_id": "run_…",
  "session": "…", "model": "…", "provider": "…", "mode": "…",
  "context_limit": 128000, "max_iterations": 1000 }
```

### `iter` (one per iteration, at the post-response seam)
```jsonc
{ "type": "iter", "iter": 0, "max_iter": 1000, "wall_ms": 120,
  "context": { "l0":…,"l1":…,"l1c":…,"l1b":…,"l2":…,"l3":…,"l4b":…,"l5":…,
               "total_est":…, "prompt_tokens_actual":…, "prompt_tokens_real_est":…,
               "drift_ratio":…, "drift_pct":…, "drift_pct_reliable":…,
               "estimate_source":… },
  "tokens": { "in":…,"out":…,"cached":…,"reasoning":…,"cost_delta":… },
  "has_text": true, "has_tool_call": true,
  "assistant_preview": "…",
  "subagents": { "active":…,"stuck":…,"stall":…,"children":[…] },
  "memory": { "task_memory_count":…,"by_status":{…},"scratchpad_count":… },
  "compaction": null | { …latest compaction this iter… },
  "status": "running" }
```

### `request` (one manifest per provider request)

Records token and byte counts — not raw prompt content — for the system prompt,
every message part, and tool schemas. `component_tokens` drives request
attribution; hashes make repeated payloads detectable without storing a second
copy of repository content.

```jsonc
{ "type": "request", "iter": 0, "token_estimate": 42000,
  "component_tokens": {
    "system": 8000, "user": 500, "assistant": 2500,
    "tool_calls": 1000, "tool_results": 25000,
    "files_images": 0, "other": 0, "tool_schemas": 5000
  },
  "messages": [
    { "index": 4, "role": "tool", "bytes": 100000, "tokens": 25000,
      "parts": 1, "part_details": [
        { "index": 0, "type": "tool_result", "tool_name": "bash",
          "bytes": 100000, "tokens": 25000 }
      ] }
  ] }
```

### `tool` (one per tool call; joined to iters by `iter`)
```jsonc
{ "type": "tool", "iter": 0, "name": "read_file", "arg_fp": "read_file:ab12",
  "ok": true, "error_code": null, "latency_ms": 30, "cache_hit": false,
  "result_bytes": 4000, "path": "a.py", "preview": "…" }
```

### `nudge` (one per corrective nudge injection)
```jsonc
{ "type": "nudge", "kind": "recoverage_stall", "iteration": 1, …extra… }
```
Kinds: `empty_response`, `loop_watchdog`, `recoverage_stall`, `loop_detect`,
`loop_detect_retryable`, `retryable_escalation`.

### `compaction` (one per compaction pass)
```jsonc
{ "type": "compaction", "iter": 1, "kind": "auto_hook",
  "tokens_before": 5000, "tokens_after": 1500, "tokens_saved": 3500,
  "msgs_before": 40, "msgs_after": 12,
  "anchor_before":…, "anchor_after":…, "anchor_delta": 1,
  "summarizer": "llm" | "mechanical" | "none",
  "keep_recent": 4, "budget": 3000 }
```
`kind` is one of `turn_start`, `auto_hook`, `emergency_preflight` — the three
trigger sites. `summarizer` is `mechanical` when the LLM summarizer fell back to
the lossy per-part truncation path (a silent quality loss worth tracking).

### `step_timing` (one per step: where that step's time went)
```jsonc
{ "type": "step_timing", "iter": 2, "wall_ms": 24310,
  "phases_ms": { "prep": 410, "api": 20950, "response": 35,
                 "approval": 0, "tools": 2880, "post": 35 },
  "ttft_ms": 3120, "generation_ms": 17830,
  "attempts": 1, "retry_wait_ms": 0,
  "tool_count": 3, "tools_sum_ms": 4100, "waiting_ms": 0 }
```
Every moment of a step falls in exactly one phase, so `phases_ms` adds up to `wall_ms`.

- `prep`: building context and the request before the provider call.
- `api`: the provider call, including retries and their backoff waits.
- `response`: parsing the reply.
- `approval`: waiting on approval prompts.
- `tools`: running the step's tool calls, measured as wall time.
- `post`: work after the tools, before the next step.

Other fields:
- `ttft_ms`: time to the first content event (text, thinking or a tool call) on the attempt that succeeded.
- `generation_ms`: `api` minus retry waits minus `ttft_ms`.
- `tools_sum_ms`: the sum of each tool's own time. When it is larger than `phases_ms.tools`, tools overlapped.
- `waiting_ms`: tool time spent waiting on a person or a peer (`ask_user_choice`, `raise_blocker`, `await_subagent`, `wait_for_thread_reply`).

### `turn_end` (one per turn; flushes and closes the file)
```jsonc
{ "type": "turn_end", "status": "completed",
  "total_in":…, "total_out":…, "total_cost":…,
  "tool_calls":…, "tool_results":…, "error": null,
  "session_totals": {…}, "iters": 3,
  "timing": { "wall_ms":…, "steps": 3,
              "phases_ms": { "setup":…, "prep":…, "api":…, "response":…,
                             "approval":…, "tools":…, "post":…, "end_of_turn":… },
              "ttft_ms": { "mean":…, "p50":…, "max":… },
              "retry_wait_ms":…, "tools_sum_ms":…, "waiting_ms":… } }
```
`timing.phases_ms` adds up to `timing.wall_ms`. It adds `setup` (before the first step) and `end_of_turn` (folding, memory promotion and saving after the last reply) to the step phases. `trace_summary` reports these totals under `timing`. Traces written before timing existed have no `step_timing` records, and their summary shows `timing: null`.

## Reading tokenizer drift

The headline field is `context.drift_pct`:

```
if prompt_tokens_actual is a reliable full-prompt signal (actual*4 >= total_est, or total_est == 0):
    drift_pct = (prompt_tokens_actual - total_est) / max(1, prompt_tokens_actual) * 100
else:
    drift_pct = 0.0     # actual is a cached delta, not a full prompt — see drift_pct_reliable
```

`prompt_tokens_actual` is the provider-reported input count. Some providers
(notably Ollama) report only the non-cached prompt **delta**, which is near-zero
in a warm loop and not the prompt size. Normalizing by that near-zero value
would blow `drift_pct` up, so it is gated: when `actual` is a tiny fraction of
the estimate, the field is zeroed and `drift_pct_reliable` is `false` (the UI
shows "drift unknown"). In that case the representative prompt size is
`prompt_tokens_real_est = total_est * drift_ratio` (the drift-corrected
estimate).

`total_est` is the harness's `cl100k_base` estimate captured immediately before
that provider request (`estimate_source: "pre_request"`); it excludes the
response archived afterward. On a model whose tokenizer is not `cl100k_base`
(for example glm), drift is systematic. It is the primary signal for diagnosing
long-horizon compaction failures: if the estimate is wrong, the compaction
budget is wrong and compaction fires at the wrong point.

## What the trace answers

The trace diagnoses why the harness underperforms on long-horizon tasks with
the model held constant:

- **Tokenizer drift** — read the drift curve. If `total_est` diverges from
  `prompt_tokens_actual`, the compaction budget (in `cl100k_base` tokens) is
  wrong for the real model.
- **Unbudgeted reasoning tokens** — read the token breakdown. Reasoning tokens
  that balloon mid-turn force `keep_recent=2` emergency compaction, visible in
  the compaction timeline as `emergency_preflight`.
- **Lossy mechanical fallback** — read the mechanical-fallback count. Each
  mechanical compaction silently lost per-part content.

The dashboard also quantifies whether nudges work (the efficacy column) and how
much redundant reading happens.

## Architecture

```
mu/trace/
  __init__.py    Public exports
  emitter.py     TraceEmitter (writes JSONL), get_emitter, build_iter_record,
                 drain_compactions, emit_nudge, emit_tool
  parser.py      parse_trace, build_series, build_summary (shared by router + CLI)
  snapshot.py    build_trace_snapshot (canvas-ready context-growth grid +
                 diverging drift strip)
```

- **Emitter** (`mu/trace/emitter.py`) — lazy-opens the JSONL file on first
  write, thread-safe, every path wrapped in `try/except` so telemetry never
  breaks the loop. `get_emitter(session)` returns `None` when disabled.
- **Hook points** — `run_start` once per run; the per-`iter` record at the
  post-response seam; per-`tool` capture at the post-execution site with real
  latency; `nudge` at each injection site; `compaction` logged in one place
  (`history.py:roll_history_summary_to_token_budget`) with the trigger kind
  stamped by each caller; `turn_end` plus flush and close in
  `session.py:send_message`'s `finally` block.
- **Read side** — `mu/gui/routers/traces.py` (`GET /api/traces`,
  `/api/traces/<run_id>`, `/raw`, `/summary`) and `mucli --trace-analyze` both
  call the shared parser and snapshot, so the GUI and CLI show identical
  numbers.

## See also

- [configuration.md](configuration.md) — `trace_enabled`, the `--trace` and
  `--trace-analyze` flags, and the `MUCLI_HOME` layout.
- [session_guide.md](session_guide.md) — the compaction system the trace
  instruments.
- [memory_guide.md](memory_guide.md) — the memory stores whose counts the trace
  records.
