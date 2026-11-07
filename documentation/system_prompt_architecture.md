# System prompt architecture

mucli assembles the model's system prompt from several components each turn, and
lets you override the base and per-mode prompts from files on disk. This page
lists the components, the assembly order, and the override mechanism.

Companion code: `mu/prompts/` (loader), `mu/commands/prompts.py` (`/prompts`),
`mu/commands/_prompt_flags.py` (CLI flags), `mu/gui/routers/system_prompts.py`
(GUI editor API), `mu/prompts/templates/` (bundled templates).

## Prompt components

| Component | Location | Responsibility |
|-----------|----------|----------------|
| `--system` CLI default | `mucli.py` | Non-agentic base instruction (the `session.system_instruction` prefix). Used as-is when agentic mode is OFF; prepended to the agentic base when ON. |
| Base prompt | `mu/prompts/templates/base.md` (fallback `AGENTIC_SYSTEM_BASE` in `utils/config.py`) | The agentic contract: operating style, a Documentation section, the tool surface taxonomy, and the numbered rules (clarify-or-act, parallel reads, agent-owned context cleanup, no dead code, verify changes, respect plan mode). Appended as `workspace_context` whenever agentic mode is ON. |
| Mode prompt | `mu/prompts/templates/<mode>.md` (fallback `AGENTIC_MODES` in `utils/config.py`) | One prompt per mode, describing that mode's loop. `AGENTIC_MODES` is generated from the templates at import (frontmatter stripped) and is only the fallback. Gates and state live in the mode engines, not in prose. |
| `AGENT_MODE_METADATA` | `utils/config.py` | Real-mode registry: display name, description, doc path, and optional specialist `tool_phases` (added to the provider schema when lazy tool exposure is on). Drives `/mode`, the GUI modes list, and the splash banner. |
| `GUI_VIEW_PANELS` | `utils/config.py` | GUI-only view-panel registry (history, memory, systemPrompts). Read-only; never agent modes — `POST /api/modes/{name}` rejects them and they never appear in `/mode`, the banner, or `--mode-prompt`. Surfaced as the `views` array in `GET /api/modes`. |
| `NUDGE_EMPTY_RESPONSE` | `utils/config.py` | Injected as a user message when the model returns no text after tool calls. |
| Mode capsule | `mu/modes/capsule.py` | The active mode's live records (current feature task and remaining criteria, open debug case, loop mission and budget, teacher profile and due reviews, default mode's unverified last turn, open blockers and work items). Rides in the request-only TURN CONTEXT; never persisted. |
| Resumption block | `loop_body.py` | Appended for resumed sessions with in-flight teacher/feature state. |
| L0–L5 hierarchical context | `mu/session/context.py` | `inject_hierarchical_context` assembles L0 time prelude, L1A context files, L1B skills, L2 conversation summary, L3 active goal, L4/L4B tool activity and retrieval, L5 history. |
| L3 memory + scratchpad snapshot | `loop_body.py` | Persisted working-memory snapshot and turn scratchpad snapshot, plus eviction notices, rebuilt each turn. |

## Assembly order (one turn)

`loop_body.py` builds the prompt in this order:

1. `base_system_prompt = session.system_instruction` (the `--system` value).
2. Append `workspace_context` =
   `{base_prompt}\n\n### CURRENT STRATEGY MODE: {MODE}\n{mode_prompt}` plus an
   `ACTIVE TOOL REGISTRIES` receipt describing the effective provider schema —
   only when agentic.
3. Turn-scoped blocks (resumption briefing, triggered skill bodies, durable
   recall, the mode capsule) go into the request-only TURN CONTEXT when
   `prompt_prefix_stable` is on, or are appended here otherwise.
4. `inject_hierarchical_context` → L0–L5.
5. Append the L3 memory and scratchpad snapshots and eviction notices.
6. `retry.py` reuses the assembled prompt across retries (no re-injection).

The base prompt and mode prompt are resolved with the priority ladder below.

### Per-iteration rebuild

Steps 4–5 run **every iteration within a turn**, so L2 (conversation summary)
and L3 (active goal, memory, scratchpad) reflect mid-turn updates instead of
being frozen at turn start. To keep this cheap:

- L1B (skills) is built **once per turn** (`session._turn_skills_block`) and
  passed to `inject_hierarchical_context` as `cached_skills=`, so each rebuild
  skips the skills-tree walk.
- L2 and L3 are reassembled from in-memory state.

A periodic **L2 progress checkpoint** (`HistoryMixin.force_progress_checkpoint`,
gated by `progress_checkpoint_every`) folds recent history into the structured
summary without advancing the compaction anchor, so a long turn that never hits
the compaction budget still gets a fresh Progress / Open-items picture.

## Overriding a prompt

### Resolution priority (highest first)

1. **Runtime `/set` override** — session variables `agentic_system_base_override`
   and `agentic_mode_prompt_<mode>`, set via `/set`, `--mode-prompt`, or the GUI.
   Wins over everything.
2. **User file** — `$MUCLI_HOME/prompts/{base,<mode>}.md` (`MUCLI_HOME` defaults
   to `~/.mucli/`).
3. **Bundled template** — `mu/prompts/templates/{base,<mode>}.md`.
4. **Hardcoded fallback** — `AGENTIC_SYSTEM_BASE` / `AGENTIC_MODES` in
   `utils/config.py` (`AGENTIC_MODES` is generated from the templates).

`get_resolved(name).source` reports which tier won: `file`, `builtin`, or
`hardcoded`. Layers 2–4 live in `mu.prompts`; layer 1 is applied at the call site
via `session.variables.get(key) or PromptLibrary.get_*()`, so a non-empty runtime
override always wins and an empty-string override falls through to the file.

### Stale overrides

A user file keeps working when the bundled template changes. When the file's
`version` is older than the bundled template's, the terminal (once per process,
at the start of a turn in that mode) and the GUI prompts panel show a notice:
*Your debug prompt override is based on v1; the bundled prompt is v2*.

- `/prompts diff <name>` shows the difference.
- `/prompts keep <name>` silences the notice until the bundled version moves
  again (recorded in `prompts/.notices.json`).
- `/prompts reset <name>` moves the override aside to `<name>.md.bak`.

### File format

```markdown
---
name: default
version: 4
description: Default coding workflow.
---
<prompt body — exactly what the model sees>
```

Frontmatter is optional but recommended. `version` is an integer surfaced by
`/prompts` and the GUI for per-session version tracking. Parsing reuses the YAML
already required by `mu.skills`, with a manual fallback when PyYAML is absent.

### Loader API (`mu/prompts/__init__.py`)

- `get_base()` / `get_mode(mode)` — resolved text (file > builtin > hardcoded).
- `get_resolved(name)` — full resolution with `source`, `path`, `version`,
  `chars`.
- `resolved_snapshot(session=None)` — per-prompt summary for `/prompts` and the
  GUI; layers in the runtime override when a session is supplied.
- `reload()` — drop the mtime-keyed cache so edits apply next turn.
- `init_templates(names, force=False)` — write template files to
  `$MUCLI_HOME/prompts/`, seeded from the bundled template (hardcoded fallback
  only when a template is missing).
- `write_override(name, text, version=None)` — persist a file (GUI PUT).
- `read_override_raw(name)` — raw file content (frontmatter + body).
- `validate(name, text)` — critical-anchor drift detection (see
  [Drift detection](#drift-detection)).

### CLI flags (`mucli.py` + `mu/commands/_prompt_flags.py`)

- `--system-file <path>` — load the non-agentic base from a file (overrides
  `--system`); `-` reads stdin.
- `--mode-prompt NAME=PATH` — install a runtime override for `base` or a mode
  (repeatable). `NAME` ∈ {base, default, debug, feature, research, loop,
  security, teacher}. Sets the same session variables as `/set` (priority 1).

### `/prompts` command (`mu/commands/prompts.py`)

```
/prompts                 — list every prompt + current source/version/chars
/prompts reload          — clear the cache (pick up file edits)
/prompts init [name|all] — write template files to $MUCLI_HOME/prompts/
/prompts show <name>     — print the currently-effective prompt text
/prompts validate [name] — check critical tool-surface anchors are present
/prompts edit <name>     — open the override file in $EDITOR (seeds it first)
/prompts keep <name>     — keep a stale override and silence its notice
/prompts reset <name>    — move the override aside so the bundled prompt applies
/prompts diff <name>     — compare an override with the bundled prompt
```

### GUI editor API (`mu/gui/routers/system_prompts.py`, prefix `/api/system-prompts`)

Distinct from `/api/prompts` (the prompt-response store that unblocks the agent
thread for `ask_user_choice` / approval).

- `GET  /api/system-prompts` — resolution snapshot.
- `GET  /api/system-prompts/{name}` — current text, source, version, chars,
  validation warnings, raw file content.
- `PUT  /api/system-prompts/{name}` — write a file override; returns validation
  warnings.
- `POST /api/system-prompts/reload` — clear the cache.
- `POST /api/system-prompts/init` — seed template files.
- `POST /api/system-prompts/{name}/reset` — delete the file override so the
  fallback takes over.

The GUI editor panel is built on this API
(`mu/gui/templates/fragments/system_prompts_panel.html`): list → select → edit →
PUT → reload. It is a view-only panel in the GUI Tools menu, not an agent mode.

### Hot-reload

Editing a file on disk does not affect the current turn (the loop reads the
prompt once per turn). Run `/prompts reload` (or `POST
/api/system-prompts/reload`) to drop the cache; the next turn picks up the edit.
The cache is mtime-keyed, so an external edit plus reload is enough — no restart.

### Fallback behavior

- No file present → the bundled template applies; if that is missing too, the
  hardcoded constant does.
- Empty-string runtime override → falls through to file/bundled/hardcoded.
- Corrupt frontmatter → parsed as empty meta; the body still loads.
- Unreadable file → logged, falls back to the next tier.
- Unknown mode name in `--mode-prompt` → `SystemExit` with the valid set.

## Drift detection

`validate(name, text)` checks that a resolved prompt still names the critical
anchors for its kind (`_CRITICAL` in `mu/prompts/__init__.py`), so a hand-edited
file that drops a frontier feature (e.g. `spawn_agent`, `plan mode`,
`retrieve_relevant_context`) surfaces as a warning rather than a silent
regression. A tuple of anchors means any-of.

Surfaces:

- `/prompts validate [name]` — CLI, prints per-prompt OK / missing anchors.
- `GET /api/system-prompts/{name}` and `PUT ...` — return `validation` warnings
  for the GUI editor to show inline.

`teacher` has no pinned anchors (free-form content) and validates clean.
