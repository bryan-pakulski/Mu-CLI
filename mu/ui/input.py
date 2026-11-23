# InputHandler (prompt_toolkit)
import os
import time
import glob
import re
import json
from html import escape
from prompt_toolkit import PromptSession
from prompt_toolkit.history import FileHistory
from prompt_toolkit.auto_suggest import AutoSuggestFromHistory
from prompt_toolkit.completion import (
    Completer,
    Completion,
    FuzzyWordCompleter,
    NestedCompleter,
    PathCompleter,
)
from prompt_toolkit.document import Document
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.keys import Keys
from prompt_toolkit.formatted_text import HTML

from mu.ui.theme.glyphs import PROMPT_ARROW, PROMPT_MARK, SEPARATOR
from mu.ui.theme.pt_style import prompt_style
from utils.config import HISTORY_DIR, VARIABLE_SCHEMA


# Every mode in mu/design/tokens.json has a prompt class (`mode-<name>`),
# styled with the mode's pigment by mu.ui.theme.pt_style.
MODE_PROMPT_STYLES = {
    "default": "mode-default",
    "debug": "mode-debug",
    "feature": "mode-feature",
    "research": "mode-research",
    "security": "mode-security",
    "teacher": "mode-teacher",
    "loop": "mode-loop",
}

def _mode_choices():
    try:
        from utils.config import AGENT_MODE_METADATA

        return {name: None for name in AGENT_MODE_METADATA}
    except Exception:
        return {"default": None}


MODE_CHOICES = _mode_choices()


def _accent_choices():
    """/accent completions: auto plus every tokens.json accent."""
    from mu.ui.theme.accent import names

    return ["auto", *names()]


def get_session_names():
    if not os.path.exists(HISTORY_DIR):
        return []
    session_files = glob.glob(os.path.join(HISTORY_DIR, "sessions", "*", "session.json"))
    sessions = [os.path.basename(os.path.dirname(path)) for path in session_files]

    # Backward compatibility for legacy single-file session storage.
    legacy_files = glob.glob(os.path.join(HISTORY_DIR, "*.json"))
    for path in legacy_files:
        sessions.append(os.path.basename(path).replace(".json", ""))

    return sorted(set(sessions))


class DynamicSessionCompleter(Completer):
    def get_completions(self, document, complete_event):
        sessions = get_session_names()
        if not sessions:
            return
        completer = FuzzyWordCompleter(sessions)
        yield from completer.get_completions(document, complete_event)


class DynamicVariableCompleter(Completer):
    def __init__(self, input_handler):
        self.input_handler = input_handler

    def get_completions(self, document, complete_event):
        if self.input_handler.variables_dict is None:
            return
        # We always get the latest keys from the dictionary reference
        completer = FuzzyWordCompleter(list(self.input_handler.variables_dict.keys()))
        yield from completer.get_completions(document, complete_event)


class GetCompleter(Completer):
    """Position-aware completer for `/get [<var> | layer [<id>]]`.

    Without a space → variable names plus the literal `layer`.
    After `/get layer <Tab>` → layer IDs (L1, L1B, ...).
    """

    def __init__(self, variable_completer):
        self._variable_completer = variable_completer
        try:
            from mu.commands.variables import LAYER_BUDGET_VARS

            self._layer_ids = tuple(LAYER_BUDGET_VARS.keys())
        except Exception:
            self._layer_ids = ("L1A", "L1B", "L2", "L3", "L5")

    def get_completions(self, document, complete_event):
        text = document.text_before_cursor
        if " " not in text:
            yield from self._variable_completer.get_completions(
                document, complete_event
            )
            if "layer".startswith(text):
                yield Completion("layer", start_position=-len(text), display="layer")
            return

        first, _, remainder = text.partition(" ")
        if first.lower() != "layer":
            return
        for layer_id in self._layer_ids:
            if layer_id.upper().startswith(remainder.upper()):
                yield Completion(
                    layer_id,
                    start_position=-len(remainder),
                    display=layer_id,
                )


class DynamicFeatureIdCompleter(Completer):
    def get_completions(self, document, complete_event):
        feature_ids = set()

        # Session-managed feature metadata records.
        for path in glob.glob(
            os.path.join(HISTORY_DIR, "sessions", "*", "features", "*.json")
        ):
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    payload = json.load(handle)
                feature_id = str(payload.get("feature_id", "")).strip()
                if feature_id:
                    feature_ids.add(feature_id)
            except (OSError, json.JSONDecodeError, AttributeError):
                continue

        if not feature_ids:
            return

        completer = FuzzyWordCompleter(sorted(feature_ids))
        yield from completer.get_completions(document, complete_event)


class _SkillNameCompleter(Completer):
    """Completes `/skills <name>` from the discovered skills registry."""

    def get_completions(self, document, complete_event):
        try:
            from mu.skills import discover_skills
        except ImportError:
            return
        names = sorted({skill.name for skill in discover_skills([])})
        if not names:
            return
        yield from FuzzyWordCompleter(names).get_completions(document, complete_event)


class _DocsNameCompleter(Completer):
    """Completes `/docs <name>` from files under `documentation/`."""

    def get_completions(self, document, complete_event):
        try:
            from mu.commands.docs import list_doc_names
        except ImportError:
            return
        names = list_doc_names()
        if not names:
            return
        yield from FuzzyWordCompleter(names).get_completions(document, complete_event)


class DynamicModelCompleter(Completer):
    """`/model <Tab>` offers the ACTIVE provider's discovered models.

    There is no static model list: each provider's `get_available_models()`
    is the source of truth (OpenAI/Gemini/Anthropic list endpoints, Ollama's
    `/api/tags`). Discovery hits the network, so results are cached per
    provider object for a short TTL to keep keystroke latency flat.
    """

    CACHE_TTL_SECONDS = 120.0

    def __init__(self, input_handler):
        self.input_handler = input_handler
        self._cache_key = None
        self._cache_models: list = []
        self._cache_at = 0.0

    def _models(self) -> list:
        source = getattr(self.input_handler, "provider_source", None)
        provider = None
        if callable(source):
            try:
                provider = source()
            except Exception:
                provider = None
        if provider is None:
            return []
        key = (id(provider), getattr(provider, "name", ""), getattr(provider, "model_name", ""))
        now = time.monotonic()
        if key != self._cache_key or now - self._cache_at > self.CACHE_TTL_SECONDS:
            try:
                discovered = list(provider.get_available_models() or [])
            except Exception:
                discovered = []
            current = str(getattr(provider, "model_name", "") or "")
            if current and current not in discovered:
                discovered.insert(0, current)
            self._cache_key = key
            self._cache_models = discovered
            self._cache_at = now
        return list(self._cache_models)

    def get_completions(self, document, complete_event):
        models = self._models()
        if not models:
            return
        # Model ids contain '-', '.', ':' — treat the whole token as one word.
        completer = FuzzyWordCompleter(models, WORD=True)
        yield from completer.get_completions(document, complete_event)


class DynamicToolCompleter(Completer):
    def get_completions(self, document, complete_event):
        try:
            from mu.tools.descriptors import TOOLS

            tool_names = sorted({tool.name for tool in TOOLS if getattr(tool, "name", "")})
        except Exception:
            tool_names = []
        if not tool_names:
            return
        completer = FuzzyWordCompleter(tool_names)
        yield from completer.get_completions(document, complete_event)


class MergedCompleter(Completer):
    """Custom class to merge multiple completers to avoid import errors across versions."""

    def __init__(self, completers):
        self.completers = completers

    def get_completions(self, document, complete_event):
        for completer in self.completers:
            yield from completer.get_completions(document, complete_event)


class SetCompleter(Completer):
    """Position-aware completer for `/set <var> <value>`.

    Without a space typed yet → suggest variable names (delegates to
    `variable_completer`), plus the literal `layer` for the
    `/set layer <id> <chars>` shortcut. After a space:

      * `/set layer <Tab>`  → suggest layer IDs (L1, L1B, L2, …)
      * `/set <bool_var> <Tab>` → `true` | `false`
      * `/set agent_mode <Tab>` → registered mode names
      * everything else → no suggestion (numeric / free-form string)
    """

    def __init__(self, variable_completer, variable_schema, mode_choices):
        self._variable_completer = variable_completer
        self._schema = variable_schema
        self._mode_choices = mode_choices
        try:
            from mu.commands.variables import LAYER_BUDGET_VARS

            self._layer_ids = tuple(LAYER_BUDGET_VARS.keys())
        except Exception:
            self._layer_ids = ("L1A", "L1B", "L2", "L3", "L5")

    def get_completions(self, document, complete_event):
        text = document.text_before_cursor
        if " " not in text:
            # Still typing the variable name — offer normal variables
            # and the `layer` keyword.
            yield from self._variable_completer.get_completions(
                document, complete_event
            )
            if "layer".startswith(text):
                yield Completion("layer", start_position=-len(text), display="layer")
            return

        # Past the name — special-case `/set layer <id> <chars>`.
        first, _, remainder = text.partition(" ")
        if first.lower() == "layer":
            if " " not in remainder:
                for layer_id in self._layer_ids:
                    if layer_id.upper().startswith(remainder.upper()):
                        yield Completion(
                            layer_id,
                            start_position=-len(remainder),
                            display=layer_id,
                        )
            return

        # Generic `/set <var> <value>` value-side completion.
        spec = self._schema.get(first)
        if spec is None:
            return
        vtype = spec.get("type")
        candidates: list = []
        if vtype is bool:
            candidates = ["true", "false"]
        elif first == "agent_mode":
            candidates = list(self._mode_choices.keys())
        if not candidates:
            return
        for c in candidates:
            if c.startswith(remainder):
                yield Completion(
                    c, start_position=-len(remainder), display=c
                )


class SlashCommandCompleter(Completer):
    """Top-level completer for slash commands.

    `prompt_toolkit.NestedCompleter` doesn't handle `/`-prefixed keys
    well: it uses `WordCompleter` with the default `\\w+` word pattern,
    so when you type `/me` the "word before cursor" is `me` (sans
    slash) and `/memory` doesn't prefix-match.

    This completer:
      * suggests slash commands when the user has typed nothing (or only
        a partial command — `/m`, `/me`, etc.);
      * descends into the per-command sub-completer once the user has
        typed a full command followed by a space (`/memory `).
    """

    def __init__(self, command_completions: dict):
        self.command_completions = command_completions
        self._commands = sorted(command_completions.keys())

    def get_completions(self, document, complete_event):
        text = document.text_before_cursor
        # Once a space appears, the command is "committed" — delegate to
        # its registered sub-completer (or show no completions if the
        # command takes no args).
        if " " in text:
            cmd, _, remainder = text.partition(" ")
            sub_completer = self.command_completions.get(cmd)
            if sub_completer is None:
                return
            sub_doc = Document(text=remainder, cursor_position=len(remainder))
            yield from sub_completer.get_completions(sub_doc, complete_event)
            return

        # No space yet — completing the command name itself. Prefix-match
        # against the slash-leading keys directly.
        for cmd in self._commands:
            if cmd.startswith(text):
                yield Completion(
                    cmd,
                    start_position=-len(text),
                    display=cmd,
                )


class InputHandler:
    def __init__(self):
        self.active_session_name = None
        self.history_root = os.path.expanduser("~/.mucli_history")
        if os.path.exists(self.history_root) and not os.path.isdir(self.history_root):
            self.history_root = os.path.expanduser("~/.mucli_history_sessions")
        os.makedirs(self.history_root, exist_ok=True)
        self.variables_dict = None  # Will be set via set_variables
        self.provider_source = None  # callable -> active provider; see set_provider_source
        path_completer = PathCompleter(expanduser=True)
        directory_completer = PathCompleter(expanduser=True, only_directories=True)
        session_completer = DynamicSessionCompleter()
        variable_completer = DynamicVariableCompleter(self)
        feature_id_completer = DynamicFeatureIdCompleter()
        tool_name_completer = DynamicToolCompleter()

        model_completer = DynamicModelCompleter(self)

        provider_completer = NestedCompleter.from_nested_dict(
            {"anthropic": None, "gemini": None, "ollama": None, "openai": None, "local": None}
        )

        tool_command_completer = NestedCompleter.from_nested_dict(
            {
                "enable": tool_name_completer,
                "disable": tool_name_completer,
                "list": None,
            }
        )

        feature_completer = NestedCompleter.from_nested_dict(
            {
                "list": None,
                "show": None,
                "new": None,
                "load": feature_id_completer,
                "delete": feature_id_completer,
                "status": feature_id_completer,
                "phases": feature_id_completer,
                "exit": None,
                "unload": None,
            }
        )

        try:
            from mu.jobs.job_settings import FIELD_BY_PATH as _JOB_RULE_PATHS
        except ImportError:
            _JOB_RULE_PATHS = {}
        _job_rule_paths = {path: None for path in _JOB_RULE_PATHS}

        _ORCH_SUBCOMMAND_COMPLETER = NestedCompleter.from_nested_dict(
            {**{sub: None for sub in ("status", "runs", "run", "nodes", "results", "approve", "reject", "continue", "pause-run",
                                      "cancel", "rollback", "accept", "quarantine", "release", "pause", "resume",
                                      "update-agents", "dashboard", "groups", "history")},
             "group": {action: None for action in ("create", "add", "remove", "rename", "delete")}}
        )

        _JOB_SUBCOMMAND_COMPLETER = NestedCompleter.from_nested_dict(
            {
                "ui": None,
                "board": None,
                "summary": None,
                "list": None,
                "show": None,
                "receipt": None,
                "diff": None,
                "sessions": None,
                "create": None,
                "respond": None,
                "changes": None,
                "continue": None,
                "discard": None,
                "cancel": None,
                "resume": None,
                "retry": None,
                "delete": None,
                "settings": {"set": dict(_job_rule_paths), "reset": dict(_job_rule_paths)},
                "toolchains": {"build": None},
                "environments": None,
                "env": {"refresh": None, "keep": None, "unkeep": None, "set": None, "clear": None},
            }
        )

        teach_completer = NestedCompleter.from_nested_dict(
            {
                "list": None,
                "new": None,
                "load": None,
                "delete": None,
                "exit": None,
                "unload": None,
                "status": None,
                "next": None,
                "grades": None,
                "curriculum": None,
                "help": None,
            }
        )

        try:
            from mu.commands.memory import LIST_TARGETS as _MEMORY_LIST_TARGETS
        except ImportError:
            _MEMORY_LIST_TARGETS = (
                "all", "task", "scratchpad",
                "L1A", "L1B", "L2", "L3", "L5",
            )
        memory_completer = NestedCompleter.from_nested_dict(
            {
                "status": None,
                "list": {target: None for target in _MEMORY_LIST_TARGETS},
                "clear": {"task": None, "scratchpad": None, "all": None},
            }
        )

        mode_completer = NestedCompleter.from_nested_dict(MODE_CHOICES)
        research_completer = NestedCompleter.from_nested_dict(
            {
                "status": None,
                "sources": NestedCompleter.from_nested_dict(
                    {"--type": None, "--min": None, "--query": None}
                ),
                "show": None,
                "bibliography": None,
                "biblio": None,
                "bib": None,
                "stats": None,
                "clear": None,
                "new": None,
            }
        )
        unset_completer = MergedCompleter(
            [
                variable_completer,
                FuzzyWordCompleter(["--all"]),
            ]
        )
        folder_subcompleter = MergedCompleter(
            [
                NestedCompleter.from_nested_dict(
                    {
                        "remove": directory_completer,
                        "clear": None,
                    }
                ),
                directory_completer,
            ]
        )
        file_subcompleter = MergedCompleter(
            [
                FuzzyWordCompleter(["clear"]),
                path_completer,
            ]
        )
        workspace_completer = NestedCompleter.from_nested_dict(
            {
                "folder": folder_subcompleter,
                "file": file_subcompleter,
                "clear": None,
            }
        )
        container_completer = NestedCompleter.from_nested_dict(
            {
                "list": None, "create": None, "start": None, "stop": None,
                "restart": None, "shell": None, "attach": None, "detach": None,
                "snapshot": None, "remove": None,
            }
        )
        template_completer = NestedCompleter.from_nested_dict(
            {"list": None, "snapshot": None, "use": None, "delete": None}
        )
        session_subcommand_completer = NestedCompleter.from_nested_dict(
            {
                "list": None,
                "load": session_completer,
                "new": NestedCompleter.from_nested_dict({
                    "--type": {"chat": None, "workspace": None, "container": None}
                }),
                "delete": session_completer,
            }
        )
        thread_completer = NestedCompleter.from_nested_dict(
            {
                "list": None,
                "new": None,
                "switch": session_completer,
                "delete": session_completer,
                "activity": None,
            }
        )
        plan_completer = NestedCompleter.from_nested_dict(
            {"on": None, "off": None, "toggle": None}
        )

        # `/set <var> <value>` — position-aware: variable names without a
        # space, value suggestions for bool / agent_mode after a space.
        set_completer = SetCompleter(variable_completer, VARIABLE_SCHEMA, MODE_CHOICES)
        ollama_completer = NestedCompleter.from_nested_dict(
            {
                "status": None,
                "models": None,
                "options": None,
                "pull": None,
            }
        )

        # Single source of truth for slash-command autocomplete.
        #
        # Curated to ~30 unique commands — no aliases, no dead entries.
        # Removed (with rationale): /exit /h /c /v (aliases of /quit /help
        # /clear /view), /f /add (aliases of /file), /cf (alias of
        # /clearfiles), /dir (alias of /folder), /sys (alias of /system),
        # /ls /rm (aliases of /list /delete), /open (alias of /load),
        # /features /tools (plural aliases), /splash (auto-runs at boot,
        # nothing else to do), /update (command was deleted earlier),
        # /clear-workspace /cw (use `/workspace clear`).
        self.command_completions = {
            # session control
            "/help": None,
            "/h": None,
            "/quit": None,
            "/q": None,
            "/clear": None,
            "/history": NestedCompleter.from_nested_dict({"clear": None, "show": None}),
            "/session": session_subcommand_completer,
            "/thread": thread_completer,
            "/container": container_completer,
            "/template": template_completer,
            "/templates": template_completer,
            "/continue": None,
            # manual compaction (focus is free-form text — no subcommands)
            "/compact": None,
            # workspace
            "/workspace": workspace_completer,
            # model / provider
            "/model": model_completer,
            "/provider": provider_completer,
            "/ollama": ollama_completer,
            # variables
            "/set": set_completer,
            "/get": GetCompleter(variable_completer),
            "/unset": unset_completer,
            "/variables": None,
            # modes & toggles
            "/mode": mode_completer,
            "/plan": plan_completer,
            "/yolo": None,
            "/accent": FuzzyWordCompleter(_accent_choices()),
            "/agentic": None,
            "/thinking": None,
            "/effort": FuzzyWordCompleter(["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"]),
            "/verbose": NestedCompleter.from_nested_dict({"on": None, "off": None, "toggle": None}),
            "/show-thinking": NestedCompleter.from_nested_dict({"on": None, "off": None, "toggle": None}),
            "/goal": NestedCompleter.from_nested_dict(
                {"set": None, "clear": None, "show": None, "help": None}
            ),
            "/profile": NestedCompleter.from_nested_dict(
                {"save": None, "use": None, "show": None, "delete": None}
            ),
            # /bash takes a free-form shell command — no useful completion list.
            "/bash": None,
            "/sh": None,
            "/!": None,
            "/research": research_completer,
            # memory / tools
            "/memory": memory_completer,
            "/tool": tool_command_completer,
            "/feature": feature_completer,
            "/teach": teach_completer,
            "/t": teach_completer,
            # diagnostics
            "/stats": NestedCompleter.from_nested_dict({"clear": None}),
            "/costs": None,
            "/pricing": None,
            "/trace": None,
            "/jobtrace": None,
            "/jobdiag": None,
            "/job-diagnostics": None,
            "/job-analysis": None,
            "/jobs": _JOB_SUBCOMMAND_COMPLETER,
            "/job": _JOB_SUBCOMMAND_COMPLETER,
            # orchestration (mu/commands/orch.py)
            "/orch": _ORCH_SUBCOMMAND_COMPLETER,
            "/orchestration": _ORCH_SUBCOMMAND_COMPLETER,
            # memory quick-write
            "/remember": None,
            # skills
            "/skills": _SkillNameCompleter(),
            # docs
            "/docs": _DocsNameCompleter(),
            # prompts (file-based system-prompt overrides)
            "/prompts": NestedCompleter.from_nested_dict(
                {
                    "reload": None,
                    "init": None,
                    "show": None,
                    "validate": None,
                    "edit": None,
                }
            ),
        }

        # Use our slash-aware top-level completer instead of NestedCompleter
        # directly. Stock NestedCompleter uses WordCompleter under the hood
        # with a default word pattern that treats `/` as a boundary, so
        # `/me` never autocompletes to `/memory`. SlashCommandCompleter
        # prefix-matches the leading slash and only descends to the
        # per-command sub-completer once a space has been typed.
        self.completer = SlashCommandCompleter(self.command_completions)

        # One Wash prompt_toolkit style for the prompt, toolbar, completion
        # menu and pickers. It defines every MODE_PROMPT_STYLES class plus
        # `plan-indicator` (lilac) and `yolo-indicator` (sun, never blinking).
        self.style = prompt_style()

        self.kb = KeyBindings()

        @self.kb.add("enter")
        def _(event):
            buff = event.current_buffer
            text = buff.text.strip()
            if text.startswith("/"):
                buff.validate_and_handle()
            else:
                buff.insert_text("\n")

        @self.kb.add("escape", "enter")
        def _(event):
            event.current_buffer.validate_and_handle()

        @self.kb.add("s-tab")
        def _(event):
            self.toggle_yolo_mode()
            if event.app:
                event.app.invalidate()

        @self.kb.add(Keys.ShiftLeft)
        def _(event):
            # Shift+Left is deliberately distinct from ordinary cursor
            # navigation. Returning the command sentinel keeps the picker on
            # the main REPL thread where interactive prompts are safe.
            event.app.exit(result="/thread")

        self.session = self._build_prompt_session(
            self._history_file_for_session("default")
        )

    def _build_prompt_session(self, history_file):
        return PromptSession(
            history=FileHistory(history_file),
            auto_suggest=AutoSuggestFromHistory(),
            completer=self.completer,
            style=self.style,
            key_bindings=self.kb,
            multiline=True,
        )

    @staticmethod
    def _safe_session_name(session_name):
        cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", str(session_name or "").strip())
        return cleaned or "default"

    def _history_file_for_session(self, session_name):
        safe = self._safe_session_name(session_name)
        return os.path.join(self.history_root, f"{safe}.history")

    def _ensure_session_history(self, session_name):
        safe_session = self._safe_session_name(session_name)
        if self.active_session_name == safe_session:
            return
        self.active_session_name = safe_session
        self.session = self._build_prompt_session(
            self._history_file_for_session(safe_session)
        )

    def set_variables(self, variables_dict):
        """Update the reference to the variables dictionary for completion."""
        self.variables_dict = variables_dict

    def set_provider_source(self, source):
        """Register a zero-arg callable returning the active provider so
        `/model` completion can discover models live (survives /provider)."""
        self.provider_source = source

    def is_yolo_enabled(self):
        if self.variables_dict is None:
            return False
        return bool(self.variables_dict.get("yolo", False))

    def is_plan_mode_enabled(self):
        if self.variables_dict is None:
            return False
        return bool(self.variables_dict.get("plan_mode", False))

    def toggle_yolo_mode(self):
        if self.variables_dict is None:
            return False
        enabled = not bool(self.variables_dict.get("yolo", False))
        self.variables_dict["yolo"] = enabled
        return enabled

    @staticmethod
    def _progress_bar(done, total, width=8):
        total = max(1, int(total or 1))
        done = max(0, min(int(done or 0), total))
        ratio = done / total
        filled = min(width, int(round(width * ratio)))
        percent = int(round(ratio * 100))
        return f"{'█' * filled}{'░' * (width - filled)} {percent:>3}%"

    def build_prompt_markup(
        self,
        session_name,
        staged_files,
        agent_mode="default",
        current_task=None,
        feature_context=None,
    ):
        """Prompt as prompt_toolkit HTML: ``μ session · mode [plan] [yolo] ›``.

        Task, feature progress and staged files ride on a muted line above
        the prompt when present. Every interpolated value is HTML-escaped.
        """
        files_text = ""
        if staged_files:
            # Note the updated accessor here for our new FileReference schema
            f_names = ", ".join([f["file_ref"]["display_name"] for f in staged_files])
            files_text = f"[Files: {escape(f_names)}]"

        mode_name = str(agent_mode or "default").lower()
        mode_style = MODE_PROMPT_STYLES.get(mode_name, "prompt")
        mode_text = (
            f" <prompt-sep>{SEPARATOR}</prompt-sep>"
            f" <{mode_style}>{escape(mode_name)}</{mode_style}>"
        )

        yolo_text = ""
        if self.is_yolo_enabled():
            yolo_text = " <yolo-indicator>[yolo]</yolo-indicator>"

        plan_text = ""
        if self.is_plan_mode_enabled():
            plan_text = " <plan-indicator>[plan]</plan-indicator>"

        task_text = ""
        if current_task:
            task = str(current_task).strip()
            if len(task) > 48:
                task = f"{task[:45]}…"
            task_text = f" <files>[Task: {escape(task)}]</files>"

        feature_text = ""
        if isinstance(feature_context, dict):
            phase_bar = self._progress_bar(
                feature_context.get("phase_done", 0),
                feature_context.get("phase_total", 1),
            )
            overall_bar = self._progress_bar(
                feature_context.get("overall_done", 0),
                feature_context.get("overall_total", 1),
            )
            feature_text = (
                f" <files>[P {phase_bar} | O {overall_bar}]</files>"
            )

        context = f"{task_text}{feature_text}"
        if files_text:
            context += f" <files>{files_text}</files>"
        context_line = f"{context.strip()}\n" if context.strip() else ""
        return (
            f"{context_line}"
            f"<prompt-mark>{PROMPT_MARK}</prompt-mark>"
            f" <prompt-session>{escape(str(session_name))}</prompt-session>"
            f"{mode_text}"
            f"{plan_text}"
            f"{yolo_text}"
            f" <prompt-arrow>{PROMPT_ARROW}</prompt-arrow> "
        )

    def build_input_toolbar_text(self):
        yolo_status = "ON" if self.is_yolo_enabled() else "OFF"
        plan_segment = " | PLAN MODE ACTIVE — writes blocked" if self.is_plan_mode_enabled() else ""
        try:  # orchestration waiting on you (cached, never starts orchestration)
            from mu.commands.orch import toolbar_segment
            orch_segment = toolbar_segment()
        except Exception:
            orch_segment = ""
        return (
            "[Meta+Enter] or [Esc] [Enter] to submit | [Shift+Left] threads | "
            f"[Shift+Tab] toggles YOLO ({yolo_status})"
            f"{plan_segment} | "
            + (f"{orch_segment} | " if orch_segment else "")
            + "/help for commands"
        )

    def build_choice_toolbar_text(self):
        yolo_status = "ON" if self.is_yolo_enabled() else "OFF"
        return f"[Shift+Tab] toggles YOLO ({yolo_status})"

    @staticmethod
    def style_toolbar(text):
        """Key-hint styling for a toolbar string: ``[key]`` in ink (bold),
        descriptions in ink-3 (G§8.4). Returns prompt_toolkit fragments."""
        fragments = []
        for part in re.split(r"(\[[^\]]+\])", str(text)):
            if not part:
                continue
            if part.startswith("[") and part.endswith("]"):
                fragments.append(("class:toolbar-key", part))
            else:
                fragments.append(("class:toolbar-hint", part))
        return fragments

    def get_input(
        self,
        session_name,
        staged_files,
        agent_mode="default",
        current_task=None,
        feature_context=None,
    ):
        self._ensure_session_history(session_name)
        message = HTML(
            self.build_prompt_markup(
                session_name,
                staged_files,
                agent_mode=agent_mode,
                current_task=current_task,
                feature_context=feature_context,
            )
        )

        def bottom_toolbar():
            return self.style_toolbar(self.build_input_toolbar_text())

        try:
            return self.session.prompt(
                message,
                bottom_toolbar=bottom_toolbar,
                prompt_continuation=self._prompt_continuation,
            ).strip()
        except KeyboardInterrupt:
            return ""
        except EOFError:
            raise EOFError

    def prompt_choice(self, prompt_text, *, choices, default=None):
        plain_prompt = re.sub(r"\[[^\]]+\]", "", str(prompt_text)).strip()
        choices_str = "/".join(str(choice) for choice in choices)
        default_suffix = f" default={default}" if default else ""
        message = HTML(
            f"<prompt-arrow>{PROMPT_ARROW}</prompt-arrow> "
            f"<prompt>{escape(plain_prompt)} [{escape(choices_str)}]"
            f"{escape(default_suffix)}</prompt> "
        )

        def bottom_toolbar():
            return self.style_toolbar(self.build_choice_toolbar_text())

        while True:
            value = self.session.prompt(
                message,
                bottom_toolbar=bottom_toolbar,
                multiline=False,
                default=default or "",
            ).strip()
            if value in choices:
                return value

    def _prompt_continuation(self, width, line_number, is_soft_wrap):
        return HTML("<prompt-sep>  · </prompt-sep>")
