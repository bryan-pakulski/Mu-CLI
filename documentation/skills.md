# Skills

A skill is a `SKILL.md` file with YAML frontmatter and a body prompt. mucli
discovers skills from disk and lists them in the system prompt under `LAYER 1B`.
The model follows a skill's body when the user's intent matches it.

## Discovery roots

Scanned in this order; a later root overrides an earlier one on a name
collision, so a workspace-local skill can shadow a built-in:

1. `<repo>/mu/skills/<name>/SKILL.md` — built-in
2. `~/.mu/skills/<name>/SKILL.md` — per user
3. `<workspace>/.mu/skills/<name>/SKILL.md` — per attached workspace

## File format

```markdown
---
name: commit-message
description: Draft a git commit message from staged diff context.
trigger: \b(commit|git\s+message)\b
---

When the user asks you to commit or write a commit message:
1. Run `git diff --cached` to inspect staged changes.
2. Draft a concise one-line subject ...
```

Frontmatter fields:

- `name` (optional) — identifier shown in `/skills` and used by `invoke_skill`.
  Falls back to the directory name.
- `description` (required) — one-line summary shown in the compact index.
- `trigger` (optional) — a case-insensitive **regex** matched against the latest
  user message. A match auto-expands the skill's full body for that turn. Invalid
  or catastrophic-backtracking patterns (`(.+)+`, `(.*)+`, ...) are ignored; the
  skill still loads.

The body is the prompt the model reads when the skill is in effect.

## How a skill's body gets into context

Every turn, the session calls `discover_skills()` (cached for 5s), drops any name
in `session.disabled_skills`, and renders the rest into `LAYER 1B`. By default
only the compact index (name + description) is included.

Two paths put a full body into context:

1. **Auto-expand on trigger.** If the `trigger` regex matches the latest user
   message, the body is included inline under `### AUTO-EXPANDED SKILLS`.
   Auto-expanded skills get budget priority, so a triggered skill is never
   dropped in favor of an index line.
2. **`invoke_skill(name)` tool.** A model-callable tool that returns any
   installed skill's full body. Use it when the index shows a relevant skill the
   trigger didn't catch.

Either way the model just reads the body and follows it; there is no separate
execution surface.

A banner shows when a skill becomes active:

- Auto-expansion: `🎯 SKILL ACTIVE: <name> · trigger` (once per turn per matched
  skill, deduped across retries).
- `invoke_skill` call: `🎯 SKILL ACTIVE: <name>`.

`/stats` tallies each path per skill: `invoke_skill` calls bump `invocations`,
trigger auto-expansions bump `auto_expansions`.

## Modes and budgets

Two session variables control the `LAYER 1B` block:

- `skills_mode` — `compact` (default) or `full`.
  - `compact`: index only; bodies arrive via auto-expand or `invoke_skill`.
  - `full`: every body inlined up to the budget.
- `skills_max_chars` — char budget for the block. Default `40000` at the default
  `context_token_limit` (scales with it, floor `6144`). `0` disables skills.

When the budget is exceeded the renderer appends
`... and N more skill(s) not shown (budget reached)` so the model knows the
remaining skills exist.

## The `/skills` command

```
/skills                  — list all installed skills (compact)
/skills <name>           — show one skill's full body + source path
/skills reload           — clear the discovery cache and rescan
/skills enable <name>    — re-enable a disabled skill
/skills disable <name>   — hide a skill from the prompt for this session
```

`disable` is in-memory only: it does not persist across sessions or remove the
file on disk.

## Worked example: workspace override

```bash
mkdir -p ./.mu/skills/commit-message
cat > ./.mu/skills/commit-message/SKILL.md <<'EOF'
---
name: commit-message
description: Project-specific commit message format.
trigger: \b(commit|git\s+message)\b
---

Always prefix the subject line with the ticket id from the branch name.
Body should mention which CI workflow exercises the change.
EOF
```

After `/skills reload`, this workspace version shadows the bundled
`commit-message` skill while you are attached to the folder.

## Built-in deep research

The `deep-research` skill auto-activates for requests like "deep dive,"
"comprehensive research," and "research report." It is distinct from ordinary
research: it requires hypothesis mapping and testing, independent-source
comparison, validation, and a final gap analysis. It writes a top-level
`REPORT.md` plus a `supporting_data/` evidence trail (research plan, source
register, evidence log, hypotheses, validation log, gap analysis) in the working
directory.

## Authoring tips

- **Make triggers specific.** `\bfoo\b` is fine; `foo` also matches `food`.
  Anchor with `\b` or include surrounding words.
- **Keep descriptions short.** They sit in the always-on index, which shares one
  budget across all skills.
- **Bodies can be long.** They only land in context when needed.
- **Test with reload.** Drop a new `SKILL.md` and run `/skills reload`; no
  restart needed.
