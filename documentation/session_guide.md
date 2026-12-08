# Sessions

A Mu-CLI session persists conversation history, task memory, and scratchpad
notes across turns and process restarts. This page covers the context layers,
compaction, and history search. For the memory stores themselves, see
[memory_guide.md](memory_guide.md).

## Context layers

The prompt sent to the model is assembled from layered context with
independent budgets:

- **L0** — base system prompt (persona, agentic harness, mode workflow).
- **L1A** — workspace context files (AGENTS.md, CLAUDE.md, MUCLI.md,
  .mu/CONTEXT.md).
- **L1B** — installed skills (compact index plus auto-expanded bodies).
- **L2** — conversation summary: a rolling compression of older history.
- **L3** — active goals and the working-memory snapshot.
- **L4 / L4B** — recent tool activity and retrieved code snippets.
- **L5** — live history: full entries from the summary anchor onward.

Non-L5 layers consume the global cap first; L5's budget is whatever remains.
So the more context the fixed layers hold, the less live history fits before
compaction.

L1A and L1B are built once per turn and cached. L2 and L3 are reassembled
every iteration from in-memory state, so a rewritten summary, a scratchpad
update, or a freshly set goal reaches the model the same turn.

### Stable prefix

With `prompt_prefix_stable` on, the system prompt is byte-stable across turns.
Turn-scoped blocks are not baked into it:

- The auto-pinned goal, any triggered skill bodies, and durable recall ride in
  a request-only **TURN CONTEXT** block on the turn's user message.
- Per-iteration data rides in a trailing **RUNTIME STATE** message.

Neither block is ever persisted to `session.json`.

### Per-layer budgets

The char budgets for L1A, L1B, L2, L3, and L4B scale with
`context_token_limit`. See the full table in
[configuration.md](configuration.md#per-layer-budgets).

## Compaction

When history grows toward the budget, the compactor rolls older messages into
the L2 summary and advances `summary_anchor`. Messages before the anchor are
no longer sent to the model, but they stay in `self.history` and on disk in
`session.json`, so history search can still reach them.

At turn end, finished-turn tool results are handled in two steps:

1. **Fold** (`turn_fold`) — the turn's tool results move into the durable
   result store, leaving recent ones in context.
2. **Roll** (`turn_roll`) — once the turn exceeds `turn_keep_budget_tokens`,
   it is summarized into L2.

Mid-turn, if a provider call would exceed the budget, a **pressure_clear** runs
(even with `auto_compaction_enabled=false`). It keeps a window of trailing
messages verbatim and protects the most recent tool results via
`tool_result_floor`, so results just received are never dropped. If a single
message's text alone exceeds the per-turn budget, it is replaced in the runtime
slice with a chunk-summarized `[CONTEXT-OVERFLOW …]` envelope; the original
stays on disk and the model is told the verbatim text is not in context.

On long turns that stay under the budget, a periodic L2 checkpoint
(`progress_checkpoint_every`) folds recent history into the summary without
compacting, so L2 keeps reflecting current progress.

Every history shrink records a ledger kind: `turn_fold`, `turn_roll`,
`pressure_clear`, or `pressure_forced`.

### Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `context_token_limit` | 480000 | Global token cap across all layers plus the response reserve. |
| `context_trim_threshold` | 0.85 | Fraction of the cap above which compaction kicks in. |
| `response_token_reserve` | 4096 | Tokens reserved for the model's reply. |
| `auto_compaction_enabled` | false | Opt in to proactive automatic compaction. Provider-overflow recovery stays on regardless. |
| `tool_result_floor` | 4 | Trailing tool-result messages compaction must leave verbatim. Loop/feature raise to ≥8. |
| `emergency_keep_recent` | 2 | Trailing messages kept verbatim by pre-flight compaction. |
| `compact_history` | false | Remove completed-turn tool metadata after a response. |
| `progress_checkpoint_every` | 0 | Fold history into L2 every N iterations without compacting. Loop/feature default 12; `0` disables. |

The char-budget variables scale with `context_token_limit`; see
[configuration.md](configuration.md#per-layer-budgets).

## History search

The `search_history` tool searches the full conversation log, including
messages compacted behind the summary anchor and no longer in active context.

```
search_history(
    query: str,              # Required — keyword/substring to search for
    role: str = None,        # "user" or "assistant"
    tool_name: str = None,   # Filter by tool name, e.g. "bash"
    include_summarized: bool = True,  # Search pre-anchor (compacted) messages
    context_messages: int = 2,        # Messages before/after each hit
    max_results: int = 20,
)
```

### Semantics

- **Case-insensitive substring match** across text, tool calls (name and
  args), tool results, file names/URIs, and image sources.
- **Relevance ranking**, highest first: exact text match, tool name, tool
  args, tool result, file name. Multiple matches in one message raise its rank.
- **Snippets**: 200 chars centered on the match for text; name plus abbreviated
  args for tool calls; first 200 chars for results.
- **Bounded**: at most `max_results` hits, with `total_matches` and `has_more`
  when more exist.

Each result carries a `before_anchor` boolean: `true` means the message is
compacted (summarized, no longer in active context), `false` means it is still
live.

### Recalling full results

When a hit is a `tool_result` cached in the `ToolResultCache`, the result
includes a `cache_key`. Call `recall(cache_key)` to retrieve the full
uncompressed result. Cache-key resolution is an O(1) reverse-index lookup by
content hash; an evicted entry drops its mapping, so a stale hash never
resolves to a reused key. If no key is available, `cache_key` is `null` and
you get only the snippet preview.

### Interfaces

TUI command:

```
/history search <query> [--role <role>] [--tool <name>] [--limit N]
```

GUI endpoint (read-only, same JSON shape as the tool):

```
GET /chat/history/search?query=<query>&role=<role>&tool_name=<tool>&max_results=<n>
```

Returns 400 if `query` is empty.

### Performance

For queries of 3+ characters, search builds an in-memory trigram inverted
index on first use and reuses it within a turn, narrowing the candidate set
before the per-part matcher runs. The index rebuilds when the history length
changes. Queries under 3 characters fall back to a linear scan. Matching is
exact-substring lexical with no vector DB or embeddings.

## Messages while the model works

You can send a message while a turn is running. It does not interrupt the turn.

1. The message waits in the session's inbox (`mu/session/interim.py`).
2. At the next step (after the current tool results, before the next model call), the agent loop adds it to the conversation.
3. The model sees it as guidance on the running task: the request frames it with the task it steers (the pinned goal, else the latest request) and asks the model to keep going unless the user explicitly changes the task. History keeps exactly what you typed.
4. If the model was about to finish, the turn keeps going so it can answer.
5. Anything still waiting when the turn ends starts a continuation turn (`origin="interim"`). It keeps the previous task as its goal instead of pinning the guidance.

Container sessions work the same way. The host forwards guidance to the worker, which delivers it at the turn's next step and reports back so the host drops its copy. Guidance the worker never reached runs as the continuation turn.

While a turn runs, the web and Android composers show two controls: Send (labelled "Add guidance") queues guidance, and Stop ■ interrupts the turn. In the terminal, Enter adds guidance and Ctrl-C stops.

Guidance never counts as the start of a request: compaction and turn collapse keep the original request, not the guidance.

On each surface:

- **Web:** type and press Enter while the model works. The message shows above the composer as *Queued*, with Cancel, until it is delivered.
- **Android:** the same. With an empty box the button is Stop; with text it is Send.
- **Terminal:** type during the turn and press Enter. The line shows as queued and joins at the next step. Shift+Tab still toggles YOLO; Ctrl-C still stops the turn, and anything left in the queue is shown back instead of being sent.

Limits: attachments can't join a running turn, and at most 20 messages can wait at once. A message can be cancelled until it is delivered (`DELETE /api/chat/interim/{id}`).

## Keeping long turns small

Long tool-heavy turns are kept small without summarizing, so the prompt cache keeps matching:

- **In-turn fold** — once the running turn passes `in_turn_fold_budget_tokens` (default 40000), its older tool results become short stubs. The last few stay in full. It folds again only after another half-budget of growth.
- **Emergency clear** — if a request would still overflow, old tool results are cleared down to `context_emergency_target_pct` (default 60%) of the prompt budget. The summarizer runs only if clearing isn't enough.
- **Bash output** — capped at 8,000 characters by default; the rest is stored.

Cleared results are never lost: `recall(<cache_key>)` returns the full text. Tool calls carrying a thinking signature stay verbatim; the results that answer them can be cleared.

Failed tool results, and the other calls in the same batch, stay verbatim only while they're in the live part of the conversation. Once folded into the summary they're summarized like everything else. Messages you pin stay verbatim everywhere.

## Turn analysis

The context map's **Turns** section (web: Context map tab; Android: Memory → Context) charts every finished turn:

- **Peak context** — the turn's fullest request, as % of the context window.
- **Cost** — the turn's estimated cost.
- Both bars are coloured by the turn's main model (the model with the most calls).

Under the chart:

- **Insights** — which model costs the most per turn, how cost tracks context use, the costliest turn, turns near the window limit, and model switches.
- **Legend** — totals per model.
- **All turns** — a table with every turn.

Each provider call records its model, tokens, cost and context size. The turn's `turn_stats` keeps `model`, `models` and `context`. Turns saved before this was recorded show cost only, and their context is shown as missing, not zero. The data is served by `GET /api/memory/turns` (`mu/session/turn_analysis.py`).

## Session capability types

A session's capability type is independent of its strategy mode:

- **chat** — conversational, research, and memory tools only; no host
  filesystem or shell.
- **workspace** — host execution with explicit workspace folders and
  approvals.
- **container** — the full Mu-CLI worker runs in a Docker sandbox with explicit
  mounts, auto-approved modifying tools, proxy-enforced egress, persistent
  state, and downloadable artifacts. See
  [container_mode.md](container_mode.md).

Strategy modes (Feature, Research, Debug, Teacher, and so on) compose with all
three capability types.
