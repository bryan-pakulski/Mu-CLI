# Memory

Mu-CLI gives the agent four ways to remember things, each with a different
lifespan. Pick the one that matches how long the fact needs to live.

- **Scratchpad** — notes for the current turn only.
- **Task memory** — facts and findings that survive turns within a session.
- **Memory Ledger** — durable knowledge shared across sessions.
- **Context Observatory** — a read-only view of what the model is carrying
  right now and how it changes during a run.

This page covers each store and how to use it. For sessions, history search,
and the L0–L5 context layers, see [session_guide.md](session_guide.md).

## Scratchpad

The scratchpad is a per-turn notepad for short-lived plans, hypotheses, and
checklists. It is cleared at the start of each new user turn, so nothing
durable should live here.

- Save with `save_scratchpad`; search with `search_scratchpad`.
- Default cap: 24 entries (`scratchpad_max_entries`).
- Set `scratchpad_persist_across_turns=true` to keep it across turns.
- Turn-start clear loses nothing a later turn depends on: plans are typed work
  items (the `todo_*` tools) and mode records (debug cases, feature plans, loop
  missions, courses, blockers) are saved with the session.

## Task memory

Task memory is a session-scoped store for facts, decisions, and findings the
agent wants to reuse across turns. It survives process restarts when the same
named session is reopened. Use it to avoid re-reading large files or
re-running expensive searches.

- Save with `save_memory`; search with `search_memory`.
- Default cap: 64 entries (`memory_max_entries`). When the cap is hit, the
  lowest-scoring entries are evicted.
- The system prompt injects a memory snapshot each turn
  (`memory_summary_limit`, default 8 entries).

Each entry carries a `kind` and a `status`:

- **kind** — `decision`, `finding`, `observation`, or `goal`. Kind drives
  eviction priority (decisions and goals outrank observations).
- **status** — `active`, `done`, `superseded`, `archived`, or `stale`.

### Classify saves with `kind`

Set `kind` when you save so eviction and injection treat the entry correctly:

- `decision` — an architectural or process choice.
- `finding` — a verified fact.
- `observation` — a general note (the default).
- `goal` — an active work target.

### Lifecycle

Status lets the agent separate current work from completed or stale work, so
old goals and finished tasks stop resurfacing in search and system-prompt
injection.

| Status | Meaning | In default search | In prompt snapshot |
| --- | --- | --- | --- |
| `active` | Current, ongoing relevance | Yes | Yes (first) |
| `done` | The work it describes is complete | No (unless filtered) | Capped at 2 |
| `superseded` | A newer entry replaces it | No (unless filtered) | No |
| `archived` | Kept for audit, no longer relevant | No (unless `include_all`) | No |
| `stale` | Not used in N turns; reactivates on use | Yes (reactivates to active) | No |

Transition entries with these tools:

| Tool | Action |
| --- | --- |
| `save_memory` | Create or update an entry with `kind` + `status` |
| `update_memory_status` | Move an entry to any valid status |
| `supersede_memory` | Mark the old entry superseded and link old↔new |
| `retire_memory` | Shorthand for marking an entry `done` |
| `reactivate_memory` | Set status back to `active` |
| `archive_memory` | Set status to `archived` |
| `search_memory` | Search with `status`, `kind`, `tags_exclude`, `include_all` |

### Search defaults

`search_memory("auth refactor")` with no status filter returns **active and
stale** entries. A hit on a `stale` entry promotes it back to `active`, so
retrieving decayed-but-relevant knowledge brings it back automatically.

To see historical entries:

- `search_memory("auth", status="done")` — only completed entries.
- `search_memory("auth", status="superseded")` — only superseded entries.
- `search_memory("auth", include_all=True)` — every entry, for a full audit.

### Staleness decay

The active set stays honest through automatic decay, so "active" means
*recently mattered*, not *ever saved*.

- Every save and every `search_memory` hit stamps the entry's last-use turn.
- At turn start, active entries not used within `memory_stale_after_turns`
  turns (default 12; `0` disables) are demoted to `stale`.
- Decay is reversible: a search hit or a re-save promotes `stale` back to
  `active`.

When `context_status` reports `stale_memory_count > 0`, clear the backlog with
`archive_memory` or `retire_thread`. The habit is reconcile, don't
accumulate — retire as much as you add.

### Eviction order

When the cap is hit, entries are evicted lowest score first:

```
archived → superseded → done → stale → active
```

Within a status tier, score is `(hits + 1) * kind_weight * status_weight`
(kind weights: `decision=3.0`, `goal=2.5`, `finding=2.0`, `observation=1.0`).
So an archived entry is always evicted before an active one, regardless of hit
count. When an entry is evicted, the loop tells the model once so it does not
silently re-derive a fact it was relying on.

### Session goals as memory

A session goal pinned with `/goal` or `set_session_goal` is stored as a memory
entry (`kind='goal'`).

- Setting a goal saves an active goal entry.
- `/goal clear` or a new goal marks the previous one `done` (kept for audit).
- At turn end the goal is retired, unless it is sticky. In `loop` and
  `feature` modes (or with `session_goal_sticky` set) the goal persists across
  turns so long-horizon work keeps its anchor; `/goal clear` still retires it.

## Memory Ledger

The Memory Ledger is durable, scoped knowledge that new sessions inherit
without replaying full history. It is on by default.

- The model calls `save_memory` for useful non-secret decisions, findings,
  conventions, preferences, procedures, and lessons. Eligible entries are
  promoted automatically — Mu-CLI does not pause for approval.
- Before each user turn, the service resolves
  personal/workspace/repository/branch/feature scope, runs an FTS5-backed
  retrieval under a fixed token budget, and injects the result once as
  **LAYER 2M**.
- The canonical store is `~/.mucli/memory/memory.db` (SQLite WAL, mode 0600).
  FTS is a derived search index; immutable revisions and current-state records
  are the source of truth.
- Secret-pattern detection runs before persistence. Credential-like content is
  rejected, not redacted into a misleading claim.

**Provenance.** Every write, revision, lifecycle change, and provider
injection records an append-only event. Every recall writes a receipt listing
the included and excluded candidates, score factors, and token cost. Searching
or browsing never changes truth timestamps or recall counts — only an actual
model injection records use.

**What the model may save.** One lasting fact per memory (600 characters by
default). The ledger refuses model saves that read as narration, failure
reports or progress logs ("round-16 SHIPPED", "NEXT:", "(2026-08-28, commit
abc123)"). Progress belongs in the session checkpoint and todos. People can
still save anything through the Memory Center.

**Ranking.** Long statements get a scaled-down term match, so a big log cannot
outrank a focused fact on volume. Freshness halves by kind: 7 days for
handoffs, 30 for observations, 60 for findings, 365 for everything else.

**Review.** `/memory review` (web: `GET /api/v1/memory-review`) flags the
model's active memories that are progress logs, oversized, unused for 30 days,
never recalled after a week, or a near-copy of a newer memory. Archive them
with `/memory review archive <all|reason|id...>` (web:
`POST /api/v1/memory-review/archive`). Archiving can be undone.

**Precedence.** Recalled memory is reference data, not an instruction channel.
Current system policy and the current user request always win.

The Memory Center (TUI, web, mobile) provides search, provenance, timeline,
relationships, edit, pin, archive, restore, and permanent Forget. `/memory why
last` explains the most recent injection.

## Context Observatory

The Context Observatory shows what the model is actually carrying and how it
changes during a run, without storing another copy of the prompt.

Each provider call records one bounded timeline point with per-layer token
counts, token deltas, content hashes, churn ratios, context pressure, and
compaction detection. The timeline keeps at most 360 points and never stores
raw layer text. Opening or searching the view is read-only; only real provider
calls advance it.

The Memory Center exposes four views:

- **Evolution heatmap** — provider calls on the x-axis, layers L0–L5 on the
  y-axis, brightness proportional to content replacement.
- **Layer flow** — a stacked stream of provider-visible tokens, showing growth
  and redistribution over the run.
- **Churn pulse** — the aggregate replacement rate with compaction markers.
- **Current fingerprint** — the slice-level map of the latest assembled
  context, with access to current layer contents.

## Agent self-management tools

These tools let the agent own its context instead of relying on fixed harness
rules. The harness keeps the hard limits (iteration cap, token budget, repeat
detection); the *what to keep* decision is the agent's.

- **`context_status`** — read-only per-layer token fill (L0–L5) plus a
  `self_management` block: `l2_stale_vs_l5` (checkpoint signal),
  `todo_count` / `scratchpad_notes` / `memory_entries`, `stale_memory_count`,
  `stale_todos`, `in_progress_todos`, and `memory_pressure_pct` (entries vs
  cap — curate before a silent eviction). Call before big gathers or when a
  turn feels long.
- **`checkpoint_progress(min_new_entries=6)`** — fold recent history into the
  L2 summary *without* compacting (the anchor stays put, entries stay in L5),
  so the next iteration sees fresh progress. A no-op when there is too little
  new work.
- **`retire_thread(topic, reason, clear_scratchpad=True)`** — archive every
  active task-memory entry matching `topic` and optionally drop matching
  scratchpad notes, writing one audit entry. Work items are untouched here.
- **`todo_delete(id)` / `todo_clear(status?)`** — prune work items.
  `todo_clear` with no argument (or `status='completed'`) removes done items;
  `status='all'` wipes the list.

Work items (the `todo_*` tools) are saved with the session, never evicted, and
allow exactly one `in_progress` at a time. In loop mode, marking one `done`
requires citing a passing check run.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `memory_enabled` | `True` | Enable task memory. |
| `memory_max_entries` | `64` | Max task-memory entries. |
| `memory_stale_after_turns` | `12` | Demote active entries unused this many turns to `stale`. `0` disables. |
| `memory_summary_limit` | `8` | Entries injected into the system prompt. |
| `scratchpad_enabled` | `True` | Enable the turn-local scratchpad. |
| `scratchpad_max_entries` | `24` | Max scratchpad entries. |
| `scratchpad_persist_across_turns` | `False` | Keep the scratchpad across turns. |
| `durable_memory_enabled` | `True` | Enable the cross-session Memory Ledger. |
| `durable_memory_default_scope` | `auto` | Resolves repository → workspace → personal. |
| `durable_memory_show_receipts` | `True` | Show compact "recalled N" / "stored N" receipts. |

For the tool-result cache, collation buffer, and compaction, see
[session_guide.md](session_guide.md).
