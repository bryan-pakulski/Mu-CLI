# Mu-CLI

Mu-CLI is a coding assistant that runs in your terminal. It works with OpenAI, Anthropic, Gemini, Ollama and local OpenAI-compatible servers. It also has a browser GUI, an Android app and a Neovim plugin.

## Requirements

- Python 3.10 or newer.
- The `patch` command.
- At least one model provider:
  - OpenAI: `OPENAI_API_KEY`.
  - Anthropic: `ANTHROPIC_API_KEY`, or an `ant auth login` profile.
  - Gemini: `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
  - Ollama: a running instance at `OLLAMA_HOST`. The hosted Ollama service also needs `OLLAMA_API_KEY`.
  - A local OpenAI-compatible server. No cloud key is needed.

## Install

1. Clone the repository and install the dependencies:

   ```bash
   git clone https://github.com/bryan-pakulski/Mu-CLI.git
   cd Mu-CLI
   pip install -r requirements.txt
   ```

2. Put `mucli` on your `PATH`:

   ```bash
   mkdir -p ~/.local/bin
   ln -sf "$(pwd)/mucli.py" ~/.local/bin/mucli
   ```

   If `~/.local/bin` is not on your `PATH`, add `export PATH="$HOME/.local/bin:$PATH"` to your shell rc.

## First run

1. Run `mucli`.
2. Pick `[+ New Session]`, or load a saved session. Sessions are saved under `~/.mucli/`.
3. Attach a workspace and ask a question:

   ```
   /workspace folder /path/to/your/repo
   explain how authentication works in this codebase
   ```

## Modes

Switch mode with `/mode <name>`.

- `default`: describe a change or ask a question.
- `feature`: splits the work into phases and tasks you approve.
- `debug`: reproduce, locate, then fix a bug.
- `research`: read-only investigation with citations.
- `loop`: works through a backlog unattended.
- `security`: an audit that proves each finding with a working proof of concept.
- `teacher`: a structured course.

`/plan` turns on plan mode, where the agent can read but not change anything.

## Command-line flags

```bash
mucli --workspace ./src                       # attach folders at startup
mucli --provider openai --model gpt-4o        # pick provider and model
mucli --session my-session                    # load a saved session
mucli --yolo                                  # approve writes automatically
mucli --system "be concise"                   # override the system instruction
mucli --debug                                 # verbose logging
mucli --gui                                   # browser GUI on port 30311
mucli --trace                                 # GUI with the Trace Analyzer open
mucli --trace-analyze ~/.mucli/trace/X.jsonl  # trace summary in the terminal
```

## Common slash commands

`/help` lists every command. The full reference is [documentation/commands.md](documentation/commands.md).

| Command | What it does |
| --- | --- |
| `/workspace` | Show attached folders and staged files |
| `/workspace folder <path>` | Attach a folder (`remove`, `clear`) |
| `/workspace file <path>` | Stage a file (`clear`) |
| `/model [name]`, `/provider <name>` | Show or switch the model or provider |
| `/mode <name>` | Switch mode |
| `/plan [on\|off\|toggle]` | Read-only plan mode |
| `/yolo` | Approve write-side tools automatically |
| `/thinking` | Toggle reasoning |
| `/agentic` | Toggle tool calling |
| `/feature <subcommand>` | Manage feature plans (`new`, `list`, `load`, `show`, `delete`) |
| `/tool <list\|enable\|disable> [name]` | Show or toggle tools |
| `/skills [name\|reload\|enable\|disable]` | List, inspect or toggle skills |
| `/remember <text>`, `/memory ...` | Save to and manage cross-session memory |
| `/research <query>` | Web search and summary |
| `/docs [name]` | Read the bundled documentation |
| `/set <key> <value>`, `/get`, `/unset`, `/variables` | Manage session variables |
| `/session [list\|load\|new\|delete]` | Manage sessions |
| `/history [clear]` | Show or clear the conversation |
| `/continue` | Resume after a pause or blocker |
| `/stats` | Token use and cost |
| `/clear` | Clear the screen |
| `/quit` (`/q`) | Exit |

## Local models

Any server that offers the OpenAI Chat Completions API works.

1. Pick **Local (OpenAI-compatible)** in the provider picker. It is in the terminal, the GUI and the Android app.
2. Enter the server's base URL (default `http://127.0.0.1:8080/v1`) and, if it needs one, an API key.
3. Refresh the model list and pick a model.

From the command line:

```bash
mucli --provider local --model glm-5.3-flash --session local-glm
mucli --provider local --local-base-url http://127.0.0.1:1234/v1
```

How it works:

- The URL is resolved on the machine running Mu-CLI, even when you use a phone or remote browser.
- The endpoint and key are saved with the session. `LOCAL_LLM_BASE_URL` and `LOCAL_LLM_API_KEY` set the defaults.
- Mu-CLI never falls back to a cloud model when the local server fails.
- The context limit comes from the server's `context_window` or `max_model_len`. Without either, it is 4,096 tokens. Set a known limit with `/set local_context_window <tokens>`; it cannot exceed what the server advertises.
- Defaults: `local_max_tokens` 2,048 and `local_request_timeout` 900 seconds.
- Only text input is supported. Tool support depends on the model.

## Browser GUI

`mucli --gui` serves the GUI at `http://127.0.0.1:30311`. `mucli --gui-stop` stops it.

The GUI covers chat, jobs, orchestration and trace analysis. Other devices must be paired before they can connect. See [documentation/security.md](documentation/security.md).

## Android app

The app connects to a running GUI. To build it and install it on a connected device:

```bash
cd mobile/android
make install
```

`make apk` builds the APK without installing it.

## Neovim plugin

The [Neovim plugin](integrations/nvim/README.md) brings workspace-aware chat and code investigation into Neovim. You can jump to sources through LSP and quickfix, and review AI edits for diagnostics in a diff. It needs Neovim 0.10+, Python 3.10+ and ripgrep. It does not need the GUI.

## Jobs

A job hands a task to an autonomous pipeline. The pipeline plans, implements, checks and reviews the change in disposable containers, then opens a draft PR. You approve the plan and decide when to push.

```
/job setup                                   # one-time checks: Docker, runtime image, models
/job Fix flaky login redirect --in ~/src/app # or: /job PROJ-123 --in ~/src/app
/jobs                                        # approve the plan, watch, review, push
```

The terminal, GUI and Android app control the same jobs. Start with [documentation/jobs_quickstart.md](documentation/jobs_quickstart.md).

## Orchestration

Orchestration runs reviewed, signed tools on a fleet of Linux machines.

- An AI helps design the tools. It never gets a shell on a node and never sees credentials.
- Nothing runs without your approval or an access-policy rule you wrote.
- Each node runs a small agent that connects out to the master over a private network.

```
mucli --gui                                    # Orchestration in the sidebar
mucli orch nodes token --labels env=dev        # enrol a node
mucli orch runs start sys.disk-usage@1 --labels env=dev --wait
mucli orch runbooks validate ./runbooks        # check runbook YAML in CI
```

Guide: [documentation/orchestration.md](documentation/orchestration.md).

## Extending Mu-CLI

- **Skills** add instructions the agent loads when a request matches. Put them in `~/.mu/skills/` or `<workspace>/.mu/skills/`. See [documentation/skills.md](documentation/skills.md).
- **Hooks** run shell commands at five points in each turn, configured in `.mu/hooks.json`. A non-zero exit at `pre_tool` can block a tool call. See [documentation/hooks.md](documentation/hooks.md).
- **Session variables** control memory, context budgets, providers and more. Set them with `/set <key> <value>`. See [documentation/configuration.md](documentation/configuration.md).
- **System prompts** can be overridden with files in `~/.mucli/prompts/`. Manage them with `/prompts`.

## Tracing

Every run writes a JSONL trace to `~/.mucli/trace/`. It covers each iteration's context layers, token counts, compactions and tool calls. The Trace Analyzer (`mucli --trace`) charts it. See [documentation/tracing.md](documentation/tracing.md).

## Documentation

Reference:

- [commands.md](documentation/commands.md): every slash command.
- [configuration.md](documentation/configuration.md): environment variables, session variables and config files.
- [security.md](documentation/security.md): workspace sandbox, secret filtering, approvals and device pairing.
- [session_guide.md](documentation/session_guide.md): sessions, history search and compaction.
- [memory_guide.md](documentation/memory_guide.md): memory and scratchpad.
- [durable_engineering_jobs.md](documentation/durable_engineering_jobs.md): the job pipeline in full.

Modes: [default](documentation/default_mode.md), [debug](documentation/debug_mode.md), [feature](documentation/feature_plan_engine.md), [research](documentation/research_mode.md), [loop](documentation/loop_mode.md), [security](documentation/security_mode.md), [teacher](documentation/teacher_mode.md).

## Repository layout

```
mu/agent/          agent loop, approvals, hooks, compaction, retries
mu/session/        sessions, history, context layers, budgets
mu/gui/            FastAPI web app and static UI
mu/jobs/           job board, workers, review
mu/orchestration/  fleet master; node/ is the node agent
mu/tools/          tool registry and handlers
mu/trace/          trace writer and parser
providers/         OpenAI, Anthropic, Gemini, Ollama, local
mobile/android/    Android app
integrations/nvim/ Neovim plugin
```

## Testing

```bash
make test
```

The suite needs Docker. See [AGENTS.md](AGENTS.md) for the test layout.

## Benchmarking

`./benchmark.sh` runs 50 pinned Terminal-Bench tasks, three attempts each. Each task is scored by its best attempt; time and tokens are reported separately.

- `./benchmark.sh --smoke` runs a quick end-to-end check.
- `./benchmark.sh --harness all --attempts 3` compares Mu-CLI with OpenCode, Claude Code and Pi.

See [bench/pack.md](bench/pack.md) for prerequisites and limits.

![MuCLI harness performance comparison](documentation/assets/mucli-harness-performance.png)
