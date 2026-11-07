# Loop Mode

Loop mode works a long-horizon **mission** in small, verified increments until
the mission is done, paused, stopped or out of budget. The user owns the
mission; the agent works it. Switch in via `/mode loop` or `/loop start`.

State lives in a typed, session-owned record (`mu/loop/state.py`, engine
`mu/loop/engine.py`) saved with the session and surviving reloads.

## The mission

A mission (`LoopMission`) has:

- **goal**, with a `goal_history` of every change and its actor;
- **done_when** criteria (`c1`, `c2`, …): stop conditions, each optionally with a
  check command (exit 0 passes by default);
- **budget**: any of `max_increments`, `max_cost_usd`, `max_runtime_s`,
  `max_turns`, and what has been `spent` against each;
- **status**: `running`, `paused`, `blocked`, `stopped` or `done`, with a reason;
- **increments**: the timeline.

Only a user surface (`/loop`, the GUI panel, mobile) can start a mission, change
its goal or budget, pause, resume, stop it, or attest a criterion. Agent attempts
are refused.

A chat message sent in loop mode while no mission is live starts one with that
message as its goal (actor `user:chat`). A message to a paused, blocked or done
mission talks about it and does not replace it; slash commands never start one.
One mission is live at a time; start a new one after stopping or finishing the
current one. The last ten finished missions are kept.

## Session flow

1. Start a mission (`/loop start`, panel Start, or a chat message with no live
   mission).
2. Work each unit as an **increment** (`loop_increment`), citing a passing check
   run as evidence.
3. Track to-dos in the **backlog** (work items); mark them `done` with evidence.
4. Check stop conditions with `loop_check_done`.
5. The mission moves to `done` when every `done_when` criterion is met; the user
   extends or finishes it.

Turns never start by themselves: each begins with a user message, or the user
pressing Start or Resume in the panel (which runs a turn as if they had sent the
goal, or "Resume the mission."). Every client sees `turn_started` and
`turn_complete`. There is no auto-continuation across turns.

## Increments

Each unit of work is recorded with `loop_increment`: `objective`, `result`
(`passed` | `failed` | `partial`), `evidence` (check run ids `r<n>`),
`work_item`, `actions`, `decision`, `next`, and any `delegations` (sub-agents
spawned). This is the timeline the panel renders.

- A `passed` increment needs at least one passing check run as evidence.
- A `failed` increment opens or links a `Remediate: …` work item.
- Every increment counts against `max_increments`.

Check runs come from `run_check`: `bash` test runs, todo or criterion checks.
Each records the command, exit code, an output excerpt and the full output in the
result store. A `bash` call recorded as a check (a test command, or
`purpose: "verify"`) ends its result with the run id (*Recorded as check run r12
(passed)*), so the agent can cite it.

## Backlog

The backlog is the session's work items (`todo_write`, `todo_set_status`,
`todo_list`). Items are never evicted, and only one is `in_progress` at a time
(starting one pauses the previous). In loop mode an item is marked `done` only
with evidence — the id of a passing check run
(`todo_set_status(id, "done", evidence=["r3"])`). A user can complete one without
evidence from a user surface by giving an override reason, recorded as an override
event.

On the web (the Plan disclosure above the composer and the panel's Backlog) and
on Android (Loop → Backlog) every open item has its verbs: a blocked one
*Unblock* / *Done…* / *Drop*, the in-progress one *Done…* / *Not now* / *Drop*, a
to-do one *Start* / *Done…* / *Drop*. *Done…* asks why: check run ids in the
answer (`r12`) are evidence, any other text is the recorded reason. The route is
`POST /api/mode-state/work/{id}` (`status`, `evidence`, `override_reason`).

## Done when

`loop_check_done` checks the open criteria: it runs each criterion's declared
check, or links passing runs the agent cites as evidence. Running a check is
approval-gated and the preview lists the commands. A criterion without a check can
be met by a linked passing run or by a user attestation (`/loop attest <id>
<why>`, or the panel), recorded as an override. When every criterion is met the
mission moves to `done`; only the user can extend it (resume re-opens the
criteria).

## Budgets

Increments are counted as recorded. Turns, cost and runtime are charged when each
loop-mode turn ends (`Session.send_message` calls `account_turn`). When any budget
is used up, the mission moves to `paused` with the reason (`cost budget reached`,
…). Resuming is refused until the user raises the budget (`/loop budget …`, or the
panel's Raise budget).

## Pause, resume, stop

The loop body checks the mission at every iteration boundary of a loop-mode turn;
when it leaves `running` the turn ends at the next boundary. A paused mission tells
the agent to answer the user but not continue mission work until they resume it. A
stopped mission cannot resume; its record stays.

The harness also pauses a live (running or blocked) mission when the user walks
away:

- Stopping a turn (the chat's Stop, Esc in the terminal) pauses it with reason
  `interrupted`.
- Leaving loop mode (`/mode`, the mode menu, or a turn that starts in another
  mode) pauses it with `loop mode is off`.

Unlike an explicit Pause, the user's next loop-mode message resumes a mission
paused this way (unless a budget is used up); Resume in the panel works too.

## Blockers

`raise_blocker` is a core tool in every mode. In loop mode raising one marks the
mission `blocked`, ends the turn and stops the watchdog. The user's next message
(or the GUI's Resolve, or `/blocker resolve`) resolves it, and when no blockers
remain the mission returns to `running`.

## Watchdog

Within a turn, when the model stops without tool calls, the loop watchdog nudges
it to continue — but **only while the mission is `running`** and no blocker was
raised this turn. With no mission, or a paused, stopped, done or over-budget one,
the watchdog stays idle and the turn ends. Its counters reset each turn: after 3
ineffective nudges it demands a plan recap, after 5 it tells the model to call
`raise_blocker`, and it stops at 8 nudges per turn.

## Context

The mission state (goal, status, budget left, done-when, last increment, backlog)
rides in the request-only TURN CONTEXT as the mode capsule; it is never saved to
history, so `session.history` holds only the user's text. `loop_status` returns
the same content plus the last five increments. In loop/feature mode
`session_goal` is sticky across turns unless the user set `session_goal_sticky`
explicitly. The scratchpad is a per-turn notepad (cleared at turn start unless
`scratchpad_persist_across_turns` is set); durable findings go to `save_memory`,
plans to work items.

## `/loop`

```
/loop                                  status: goal, budget left, done-when, last increment, backlog
/loop start <goal> [--done "<text>" [--check "<cmd>"]]... [--max-increments N]
                   [--max-cost USD] [--max-hours H] [--max-minutes M] [--max-turns N]
/loop pause [reason] | resume | stop [reason]
/loop goal <text>
/loop budget --max-cost USD --max-hours H ...
/loop attest <criterion id> <why>
```

`/loop start` also switches the session to loop mode. `--check` attaches a command
(must exit 0) to the preceding `--done` criterion.

## Panel and mobile

The GUI loop panel uses the shared mode shell
([mode_workspaces.md](mode_workspaces.md)). The header's state sentence reads like
*Running · increment 12 · $3.40 of $10 · 2h 10m left*; the one primary action is
Start a mission, Pause or Resume; a meter shows the tightest budget. Tabs:

- **Mission**: the goal, done-when rows with evidence or attestation, and *Stop
  mission…* (confirmed).
- **Timeline**: increments as rows; each opens a sheet with actions, evidence runs
  and the decision.
- **Backlog**: work items with the current one marked; *Add item*.

**Now** lists open blockers, *Budget reached* (Raise budget / Finish) and *Mission
done — extend or finish?*. The routes are `GET /api/loop/state`,
`POST /api/loop/start|control|goal|budget|backlog` and
`/api/loop/criteria/{id}/attest`; every write runs through the engine with the
surface as the actor. The Android Loop screen shows the mission, timeline and
backlog, with Pause/Resume and Stop.

## Long-horizon context freshness

The model chooses useful completion boundaries and relevant evidence.
`context_status` reports projected request size, available context and a bounded
list of result identifiers. Large relevant context stays available: the default
`auto_compaction_token_limit=0` uses the provider-aware budget, and automatic
cleanup is a fallback near that budget that clears eligible old results (no
summarizer call) before rolling history into L2. The active user request and
recent tool results stay protected; cleanup advances the summary anchor without
deleting the durable transcript (`search_history` still finds old receipts,
`recall` recovers cached payloads by reference).

The harness also keeps the model oriented on long runs:

- **Per-iteration L2/L3 rebuild** — the conversation summary (L2) and active goal
  (L3) are reassembled from in-memory state every iteration, not frozen at turn
  start. L1 workspace files and L1B skills are cached per turn, so the freshness
  is cheap.
- **Auto-recall of cached reads** — a repeat `read_file` / `get_chunk` /
  `list_dir` / `search_*` on an *unchanged* file (validated by mtime+size)
  short-circuits to the tool-result cache instead of re-reading from disk.
  Loop/feature modes also grow the cache (≥256 entries / ≥2 MB) and raise the
  tool-result floor to ≥8 so more recent reads survive compaction.
- **Context-gathering stall detection** — consecutive iterations that re-cover
  already-read paths *without* a concrete change (write/bash/spawn) trip a "stop
  gathering, act" re-orient nudge after `recoverage_stall_threshold` (default 4)
  iterations, with a cooldown.
- **Optional periodic L2 checkpoints** — every `progress_checkpoint_every`
  iterations (`0` = off), recent history is folded into the structured summary
  without compacting (the anchor stays, entries stay verbatim in L5).

For repetitive work, keep a short progress checkpoint with the goal, filters,
resume cursor, completed counts, confirmed writes, unresolved exceptions and next
action. Aggregate completed batches instead of listing every item. This applies to
ordinary long turns as well as loop and feature modes.

See [configuration.md](configuration.md#loop-mode) for every knob and its default.

### Selective tool-result clearing

The model can call `clear_tool_results` with result identifiers from
`context_status.working_context.candidates` (paginated oldest first; page with
`candidate_offset` / `candidate_limit` 1–100). Only selected results change:

- `action="keep"` pins evidence and its call bundle against summarization.
- `action="clear"` replaces eligible payloads with recall references.
- `action="restore"` releases a previous retention decision.

Clearing refuses recent result bundles, pinned/protected evidence, failures,
pending outcomes and provider-signed content, and verifies durable storage before
changing the projection. Raw history is never rewritten; retention and checkpoint
state survive session reload, and `recall` recovers cleared receipts from saved
history. Neither clearing nor restoring runs the original tool or a summarizer.

A checkpoint can ride with the call — a bounded field update within L2 (outside
the rolling summary), accepting `progress`, `decisions`, `resume`, `exceptions`,
`next_action` and `constraints`, up to 6,000 JSON characters total. Invalid or
oversized checkpoints are rejected. Record confirmed outcomes separately from
attempts; never infer success because a result was archived.

```json
{
  "result_ids": ["identifier-from-context-status"],
  "action": "clear",
  "checkpoint": {
    "progress": "20 batches confirmed complete",
    "resume": "exact cursor returned by the tool",
    "exceptions": "Two uncertain writes need verification",
    "constraints": "Never send replies",
    "next_action": "Read the next batch"
  }
}
```

When clearing is insufficient, `compact` accepts the same checkpoint plus
`preserve_result_ids`, `clear_result_ids` and `through_index` (the last saved
history message eligible for summarization). It keeps later work and protected
call/result bundles intact. `context_status` and iteration traces expose clearing
savings, latency and summary-call counters.

## Reaching the iteration cap

When a turn hits `max_iterations` mid-work, the agent runs **one final
consolidation turn** (tools disabled): a user message asks the model to state what
it accomplished, what remains and any blocker, and the response is appended to
history and persisted to task memory (`max_iterations_consolidation`) so the next
turn inherits the handoff. The guard resets each turn.

## Safety guards (loop detection)

Loop-detection guards (`mu/agent/loop_detection.py` + `mu/agent/loop_body.py`) are
active by default across all modes and bite hardest in loop mode:

- **Tight repeat detection** — the same tool-call sequence repeating
  back-to-back. Trips after `loop_detection_repeat_threshold` (default 5)
  consecutive repeats.
- **Periodic repeat detection (R7)** — the same tool-name sequence repeating with
  up to `loop_detection_periodic_max_period` (default 6) other calls in between.
  Catches slower cycles.
- **Retryable-failure escalation (R8)** — when a single tool hits the same
  retryable error `retryable_escalation_threshold` (default 3) times in one turn
  with *different* args, an escalation message tells the model to change approach.
- **Context-gathering stall detection** — see above.

All are configurable via `/set`; see
[configuration.md](configuration.md#loop-mode) for the defaults.
