"""Tool registry descriptors and approval metadata.

This module owns:
  * `ToolDescriptor` / `ToolExecutionContext` dataclasses
  * `TOOLS` / `TOOL_DESCRIPTORS` / `COLLATED_TOOLS` registry data
  * Descriptor introspection (`get_tool_descriptor`, `get_tool_definition`,
    `list_tool_descriptors`, `serialize_tool_descriptor`)
  * Approval metadata (`tool_requires_approval`, `get_modifications`)
  * Factory helpers (`_build_descriptor`, `build_tool_context`)

Every concrete tool registers via the `@tool` decorator in
`mu/tools/<group>/handlers.py`. `TOOLS` and `TOOL_DESCRIPTORS` are
initially empty here — the bridge in `mu/tools/__init__.py` mirrors
each `@tool` registration into both when its module imports.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
from dataclasses import dataclass
from typing import Any

from providers.base import ToolDefinition


# =================================================================== dataclasses


@dataclass(frozen=True)
class ToolDescriptor:
    definition: ToolDefinition
    execution_kind: str
    preview_policy: str
    server_policy: str
    result_mode: str
    handler_key: str
    error_mode: str = "text_error"
    summary_builder: str | None = None
    # Phased exposure (spec #9): "core" tools are always exposed; specialist
    # phases ("feature", "research", "security", ...) are filtered out of
    # the schema unless `lazy_tools_enabled` is on AND the phase is active.
    # Default "core" so untagged tools stay visible under the phase filter.
    phase: str = "core"
    group: str = ""
    # "always_human" cannot be bypassed by YOLO/container automation.
    approval_policy: str = "default"


@dataclass(frozen=True)
class ToolExecutionContext:
    folder_context: Any
    ui: Any = None
    variables: dict | None = None
    invocation_source: str = "session"
    session: Any = None


def _build_descriptor(
    definition: ToolDefinition,
    *,
    execution_kind: str,
    preview_policy: str,
    server_policy: str,
    result_mode: str,
    handler_key: str,
    error_mode: str = "text_error",
    summary_builder: str | None = None,
    phase: str = "core",
    group: str = "",
    approval_policy: str = "default",
) -> ToolDescriptor:
    return ToolDescriptor(
        definition=definition,
        execution_kind=execution_kind,
        preview_policy=preview_policy,
        server_policy=server_policy,
        result_mode=result_mode,
        handler_key=handler_key,
        error_mode=error_mode,
        summary_builder=summary_builder,
        phase=phase,
        group=group,
        approval_policy=approval_policy,
    )


def build_tool_context(
    folder_context,
    ui=None,
    variables: dict | None = None,
    *,
    invocation_source: str = "session",
    session: Any = None,
) -> ToolExecutionContext:
    return ToolExecutionContext(
        folder_context=folder_context,
        ui=ui,
        variables=variables,
        invocation_source=invocation_source,
        session=session,
    )


# =================================================================== registry


# Empty placeholders — the `@tool` decorator in `mu/tools/__init__.py`
# mirrors every registration into both maps.
TOOLS: list[ToolDefinition] = []
TOOL_DESCRIPTORS: dict[str, ToolDescriptor] = {}
TOOL_DESCRIPTOR_OVERRIDES: dict[str, dict] = {}


def filter_tools_by_phase(tools, active_phases) -> list:
    """Spec #9: keep only tools whose descriptor ``phase`` is in
    ``active_phases``. Tools without a registered descriptor (phase defaults
    to "core") always pass. Used by the loop's ``active_tools`` filter when
    ``lazy_tools_enabled`` is on; a no-op when all phases are active."""
    try:
        phases = set(active_phases or ["core"])
        if "core" not in phases:
            phases.add("core")
        out = []
        for t in tools:
            desc = TOOL_DESCRIPTORS.get(t.name)
            phase = desc.phase if desc is not None else "core"
            if phase in phases:
                out.append(t)
        return out
    except Exception:  # noqa: BLE001
        return list(tools)


_KNOWN_MODE_TOOL_PHASES = frozenset({"debug", "feature", "loop", "research", "security", "teacher"})


def _mode_tool_phase_policy(mode: str) -> tuple[set[str], set[str]]:
    """Return ``(all_mode_phases, phases_owned_by_mode)``.

    The small fallback set keeps mode registries fail-closed during an unusual
    partial-import failure.  ``AGENT_MODE_METADATA`` remains authoritative and
    extends the set automatically when a new mode declares tool phases.
    """
    all_mode_phases = set(_KNOWN_MODE_TOOL_PHASES)
    active_mode_phases: set[str] = set()
    normalized_mode = str(mode or "default").strip().lower() or "default"
    try:
        from utils.config import AGENT_MODE_METADATA

        for mode_name, metadata in AGENT_MODE_METADATA.items():
            declared = {
                str(phase).strip().lower()
                for phase in (metadata.get("tool_phases") or [])
                if str(phase).strip()
            }
            all_mode_phases.update(declared)
            if str(mode_name).strip().lower() == normalized_mode:
                active_mode_phases.update(declared)
    except (ImportError, AttributeError, TypeError):
        if normalized_mode in _KNOWN_MODE_TOOL_PHASES:
            active_mode_phases.add(normalized_mode)
    return all_mode_phases, active_mode_phases


# Small-window profile (provider_latency_ollama_openai.md §6): the core tools a coding agent
# needs; mode-owned tools of the active mode are added on top.
SMALL_WINDOW_TOOLS = frozenset({
    "read_file", "get_chunk", "list_dir", "search_for_string", "search_references", "retrieve_relevant_context",
    "write_file", "apply_diff", "search_and_replace_file", "bash", "bash_background", "bash_status", "bash_logs",
    "todo_write", "todo_set_status", "todo_list", "save_memory", "search_memory", "save_scratchpad",
    "spawn_agent", "await_subagent", "flush", "discard_deferred_context", "context_status", "compact",
    "checkpoint_progress", "ask_user_choice", "raise_blocker", "recall", "result_range", "result_search",
})


def _first_sentence(text: str, limit: int = 160) -> str:
    text = " ".join(str(text or "").split())
    for stop in (". ", "\n"):
        if stop in text:
            text = text.split(stop, 1)[0] + "."
            break
    return text[:limit]


def _trim_schema(schema):
    if isinstance(schema, dict):
        out = {}
        for key, value in schema.items():
            if key == "description" and isinstance(value, str):
                out[key] = _first_sentence(value, 100)
            elif key == "examples":
                continue
            else:
                out[key] = _trim_schema(value)
        return out
    if isinstance(schema, list):
        return [_trim_schema(item) for item in schema]
    return schema


def small_window_tools(tools, mode: str) -> list:
    """Compact tool set with first-sentence descriptions and trimmed parameter docs."""
    _mode_phases, active_mode_phases = _mode_tool_phase_policy(mode)
    out = []
    for tool_definition in tools:
        descriptor = TOOL_DESCRIPTORS.get(tool_definition.name)
        phase = descriptor.phase if descriptor is not None else "core"
        if tool_definition.name not in SMALL_WINDOW_TOOLS and phase not in active_mode_phases:
            continue
        out.append(ToolDefinition(name=tool_definition.name, description=_first_sentence(tool_definition.description),
                                  parameters=_trim_schema(tool_definition.parameters),
                                  requires_approval=tool_definition.requires_approval))
    return out


def filter_tools_for_mode(tools, mode: str) -> list:
    """Hide every mode-owned tool except those owned by the active mode.

    This boundary is unconditional: disabling optional lazy exposure must not
    reveal Feature, Research, Security, or Teacher schemas in another mode.
    """
    mode_phases, active_mode_phases = _mode_tool_phase_policy(mode)
    out = []
    for tool_definition in tools:
        descriptor = TOOL_DESCRIPTORS.get(tool_definition.name)
        phase = descriptor.phase if descriptor is not None else "core"
        if phase not in mode_phases or phase in active_mode_phases:
            out.append(tool_definition)
    return out


def resolve_active_tool_phases(
    variables: dict | None,
    loaded_phases: list[str] | set[str] | tuple[str, ...] | None = None,
) -> list[str]:
    """Return effective lazy-tool phases for one provider request.

    Explicit ``active_tool_phases`` and phases activated through ``load_tools``
    remain additive only for phases that are not owned by an agent mode. Mode
    phases are exclusive: the selected mode's declared phases are included and
    every other mode's phases are removed.
    """
    values = variables or {}
    phases = {
        str(phase).strip().lower()
        for phase in (values.get("active_tool_phases") or ["core"])
        if str(phase).strip()
    }
    phases.update(
        str(phase).strip().lower()
        for phase in (loaded_phases or [])
        if str(phase).strip()
    )
    phases.add("core")

    mode = str(values.get("agent_mode", "default") or "default").strip().lower()
    mode_phases, active_mode_phases = _mode_tool_phase_policy(mode)
    phases.difference_update(mode_phases)
    phases.update(active_mode_phases)

    return ["core", *sorted(phase for phase in phases if phase != "core")]


# Optional (non-mode) lazy phases and when they matter. Rendered into the
# "ACTIVE TOOL REGISTRIES" block so the model knows what `load_tools` can
# surface without carrying every schema on every request.
OPTIONAL_TOOL_PHASES: dict[str, str] = {
    "attachment": "user-uploaded attachments (auto-on when attachments exist)",
    "thread": "peer-thread coordination (auto-on when peer threads exist)",
    "memory_curation": "durable-memory lifecycle: supersede/retire/archive/retire_thread",
    "trace": "agent-run trace analysis: list_traces/trace_summary/trace_series/trace_iteration",
    "browser": "headless-Chromium page snapshot + HTML self-review",
    "codex": "best_of_codex parallel read-only proposals",
    "orchestration": "fleet orch_* tools (auto-on in orchestration sessions; unavailable elsewhere)",
    "notes": "search, read, fetch files, history, comment and draft over the user's own notes (auto-on once they have notes)",
    "fleet": "read-only fleet_overview / fleet_results (auto-on once orchestration is set up on this machine)",
}


def infer_contextual_tool_phases(session) -> list[str]:
    """Optional phases that should be active because live session state
    makes them relevant: an orchestration session -> ``orchestration``; peer
    threads present -> ``thread``; uploaded attachments present ->
    ``attachment``. Best-effort and read-only."""
    phases: list[str] = []
    if session is None:
        return phases
    variables = getattr(session, "variables", None) or {}
    if str(variables.get("session_type") or "").lower() == "orchestration":
        phases.append("orchestration")
        phases.append("fleet")
    else:
        # Read-only fleet tools in every session once orchestration exists here (never creates it).
        try:
            from mu.orchestration.attention import peek
            if peek(max_age_s=60.0) is not None:
                phases.append("fleet")
        except Exception:  # noqa: BLE001 — never block prompt assembly
            pass
    # Note tools once the operator has notes (never inside a container, which has none).
    try:
        from mu import notes
        if notes.root().is_dir():
            phases.append("notes")
    except Exception:  # noqa: BLE001 — never block prompt assembly
        pass
    try:
        coordinator = getattr(session, "thread_coordinator", None)
        meta = getattr(session, "thread_meta", None)
        if coordinator is not None and meta is not None:
            threads = coordinator.list_threads()
            own = getattr(meta, "thread_id", None)
            if any(t.get("thread_id") != own for t in threads):
                phases.append("thread")
    except Exception:  # noqa: BLE001 — never block prompt assembly
        pass
    try:
        registry = getattr(session, "attachment_registry", None) or getattr(
            getattr(session, "session_manager", None), "attachment_registry", None
        )
        if registry is not None and registry.list(limit=1):
            phases.append("attachment")
    except Exception:  # noqa: BLE001
        pass
    return phases


_COLLATED_TOOL_NAMES = {
    "get_workspace_details",
    "read_file",
    "search_for_string",
    "search_references",
    "retrieve_relevant_context",
    "get_chunk",
    "list_dir",
    "url_grounding",
    "research_fetch",
    "web_search",
    "arxiv_search",
    "doi_resolve",
    "reddit_search",
    "stackoverflow_search",
    "hackernews_search",
    "read_document",
    "read_attachment",
    "search_attachments",
}


COLLATED_TOOLS = sorted(_COLLATED_TOOL_NAMES)


def _default_result_mode(tool_name: str) -> str:
    return "structured+collated" if tool_name in _COLLATED_TOOL_NAMES else "structured"


def _default_server_policy(tool_name: str) -> str:
    if tool_name in {"flush"}:
        return "session_only"
    return "allowed"


# =================================================================== introspection


def get_tool_definition(tool_name: str) -> ToolDefinition | None:
    descriptor = get_tool_descriptor(tool_name)
    return descriptor.definition if descriptor else None


def get_tool_descriptor(tool_name: str) -> ToolDescriptor | None:
    descriptor = TOOL_DESCRIPTORS.get(tool_name)
    if descriptor is not None:
        return descriptor
    # Fall through to the unified `mu.tools` registry — covers tools that
    # registered through `@tool` before this module's descriptors dict was
    # populated.
    try:
        from mu import tools as _mut
    except ImportError:
        return None
    return _mut.get(tool_name)


def list_tool_descriptors() -> list[ToolDescriptor]:
    return [TOOL_DESCRIPTORS[tool.name] for tool in TOOLS if tool.name in TOOL_DESCRIPTORS]


def serialize_tool_descriptor(tool_name: str) -> dict | None:
    descriptor = get_tool_descriptor(tool_name)
    if not descriptor:
        return None

    definition = descriptor.definition
    return {
        "name": definition.name,
        "description": definition.description,
        "parameters": definition.parameters,
        "requires_approval": definition.requires_approval,
        "execution_kind": descriptor.execution_kind,
        "preview_policy": descriptor.preview_policy,
        "server_policy": descriptor.server_policy,
        "result_mode": descriptor.result_mode,
        "handler_key": descriptor.handler_key,
        "error_mode": descriptor.error_mode,
        "summary_builder": descriptor.summary_builder,
        "phase": descriptor.phase,
        "group": descriptor.group,
        "approval_policy": descriptor.approval_policy,
    }


# =================================================================== approval metadata


def tool_requires_approval(tool_name: str, args: dict) -> bool:
    """Checks if a tool call requires user approval."""
    tool_def = get_tool_definition(tool_name)
    if not tool_def:
        return False

    if tool_name == "batch_job":
        commands = args.get("commands", [])
        for cmd in commands:
            if tool_requires_approval(cmd.get("tool_name"), cmd.get("tool_args", {})):
                return True
        return False

    return tool_def.requires_approval


def tool_approval_policy(tool_name: str, args: dict) -> str:
    """Return the strongest approval policy for a call and its children."""

    descriptor = get_tool_descriptor(tool_name)
    policy = descriptor.approval_policy if descriptor is not None else "default"
    if tool_name != "batch_job":
        return policy
    for command in args.get("commands", []) or []:
        if not isinstance(command, dict):
            continue
        child_policy = tool_approval_policy(
            str(command.get("tool_name") or ""),
            command.get("tool_args") or {},
        )
        if child_policy == "always_human":
            return child_policy
    return policy


def get_modifications(
    tool_name: str, args: dict, folder_context
) -> list[tuple[str, str, str]]:
    """Returns a list of (original_content, new_content, filename) tuples
    for tools that modify files. Used to render diffs at approval time."""
    if tool_name == "batch_job":
        results = []
        commands = args.get("commands", [])
        for cmd in commands:
            mod = get_modifications(
                cmd.get("tool_name"), cmd.get("tool_args", {}), folder_context
            )
            if mod:
                results.extend(mod)
        return results

    filename = args.get("filename") or args.get("file")
    if not filename:
        return []

    abs_path = os.path.abspath(os.path.expanduser(filename))

    original_content = ""
    if os.path.exists(abs_path):
        try:
            with open(abs_path, "r", encoding="utf-8") as f:
                original_content = f.read()
        except Exception:
            pass

    if tool_name == "write_file":
        return [(original_content, args.get("content", ""), filename)]

    elif tool_name == "apply_diff":
        diff = args.get("diff", "")
        if not original_content:
            return [("", "", filename)]

        from mu.tools.file.handlers import _sanitize_diff

        diff = _sanitize_diff(diff, filename)

        with tempfile.NamedTemporaryFile(mode="w", delete=False) as tmp_orig:
            tmp_orig.write(original_content)
            tmp_orig_path = tmp_orig.name
        with tempfile.NamedTemporaryFile(mode="w", delete=False) as tmp_diff:
            tmp_diff.write(diff)
            tmp_diff_path = tmp_diff.name

        try:
            result = subprocess.run(
                [
                    "patch", "-u", "-l", "-F3",
                    tmp_orig_path, "-i", tmp_diff_path, "-o", "-",
                ],
                capture_output=True,
                text=True,
            )
            new_content = (
                result.stdout if result.returncode == 0 else f"ERROR: {result.stderr}"
            )
            return [(original_content, new_content, filename)]
        except FileNotFoundError:
            return [
                (
                    original_content,
                    "ERROR: 'patch' utility not found on system.",
                    filename,
                )
            ]
        except Exception as e:
            return [(original_content, f"ERROR: {e}", filename)]
        finally:
            if os.path.exists(tmp_orig_path):
                os.unlink(tmp_orig_path)
            if os.path.exists(tmp_diff_path):
                os.unlink(tmp_diff_path)

    return []
