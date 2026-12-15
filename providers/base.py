# Abstract LLMProvider and standardized message schemas.
#
# This file defines the contract that every LLM provider implements. The
# important surfaces:
#
#   * Message / MessagePart           — provider-agnostic conversation format.
#   * ToolDefinition                  — JSON-schema description of a tool the
#                                       model may call.
#   * StreamEvent                     — single event yielded from `stream()`.
#   * CacheHint                       — opt-in prompt-caching hints; each
#                                       provider interprets in its own way.
#   * LLMProvider                     — abstract base. Subclasses implement
#                                       `generate()` (required) and may
#                                       override `stream()` to do real SSE.
#                                       Providers that override `stream()` can
#                                       have `generate()` collapse to a single
#                                       call to `drain_stream()`.
import json
from abc import ABC, abstractmethod
from typing import (
    Any,
    Callable,
    Dict,
    Iterable,
    Iterator,
    List,
    Optional,
)
from dataclasses import dataclass, field


@dataclass
class FileReference:
    uri: str
    mime_type: str
    display_name: str


@dataclass
class MediaData:
    """Provider-agnostic inline media resolved from a durable registry ID."""

    data: bytes
    mime_type: str
    source: Optional[str] = None  # original file path or URL, for display
    display_name: Optional[str] = None


@dataclass
class ImageData(MediaData):
    """Backward-compatible image-specific media payload."""


@dataclass
class MessagePart:
    type: str  # text, file, tool_call/result, image_input, or media_input
    text: Optional[str] = None
    file_ref: Optional[FileReference] = None
    inline_data: Optional[bytes] = None
    image: Optional[ImageData] = None
    media: Optional[MediaData] = None

    # For agentic tool calls (Model -> User)
    tool_name: Optional[str] = None
    tool_args: Optional[Dict[str, Any]] = None
    thought_signature: Optional[str] = None
    tool_call_id: Optional[str] = None  # provider-issued id; used to pair tool_call ↔ tool_result

    # For agentic tool results (User -> Model)
    tool_result: Optional[Any] = None
    media_inputs: List[MediaData] = field(default_factory=list)


@dataclass
class ToolDefinition:
    name: str
    description: str
    parameters: Dict[str, Any]  # JSON Schema format
    requires_approval: bool = True


@dataclass
class Message:
    role: str  # 'user', 'assistant', 'system', 'tool'
    parts: List[MessagePart] = field(default_factory=list)


def tool_result_json(payload: Any) -> str:
    """Wire form of a structured tool result: compact single-line JSON (no indentation —
    whitespace the model never needs, re-sent on every request)."""
    return json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)


# ------------------------------------------------------------------ replay projection
#
# ``MessagePart.thought_signature`` carries opaque provider replay data: Anthropic thinking /
# redacted_thinking blocks, OpenAI Responses encrypted reasoning items, Gemini thought
# signatures. Providers only need it for the current tool loop and do not count earlier turns'
# replay data toward the context window, so requests drop it everywhere else. This is a request
# projection: ``session.history`` keeps every signature.

#: Keep replay data only on the latest assistant message, when it called tools (Anthropic:
#: thinking blocks are required for the last assistant turn of a tool-use loop only).
REPLAY_LAST_TOOL_TURN = "last_tool_turn"
#: Keep replay data on every assistant message of the current user turn (Gemini validates
#: thought signatures for the current turn; OpenAI reasoning items continue within one turn).
REPLAY_CURRENT_TURN = "current_turn"
#: Drop all replay data (overflow recovery).
REPLAY_NONE = "none"


def replay_keep_indices(messages: List["Message"], scope: str) -> set:
    """Indices of the assistant messages whose replay data a request must keep under ``scope``."""
    assistants = [i for i, m in enumerate(messages) if getattr(m, "role", "") == "assistant"]
    if scope == REPLAY_NONE or not assistants:
        return set()
    last = assistants[-1]
    if scope == REPLAY_LAST_TOOL_TURN:
        has_call = any(getattr(p, "type", "") == "tool_call" for p in messages[last].parts)
        return {last} if has_call else set()
    # The current turn starts at the last user message with content other than tool results
    # that an assistant message answered; a trailing user message (the RUNTIME STATE block, a
    # nudge not yet answered) does not open a new turn.
    start = -1
    for index in range(last):
        message = messages[index]
        if getattr(message, "role", "") == "user" and any(
            getattr(p, "type", "") != "tool_result" for p in message.parts
        ):
            start = index
    return {i for i in assistants if i > start}


def project_replay(messages: List["Message"], scope: str) -> List["Message"]:
    """``messages`` with replay data kept only where ``scope`` requires it.

    Tool results never carry replay data. Returns new ``Message`` objects only where
    something changed; the inputs (and so ``session.history``) are never mutated."""
    import dataclasses

    keep = replay_keep_indices(messages, scope)
    out: List[Message] = []
    for index, message in enumerate(messages):
        parts = list(getattr(message, "parts", []) or [])
        changed = False
        new_parts = []
        for part in parts:
            if getattr(part, "thought_signature", None) and (
                index not in keep or getattr(part, "type", "") == "tool_result"
            ):
                part = dataclasses.replace(part, thought_signature=None)
                changed = True
            new_parts.append(part)
        out.append(Message(role=message.role, parts=new_parts) if changed else message)
    return out


INTERRUPTED_RESULT = "No result was returned for this tool call (it was interrupted before it completed)."


def pair_tool_rounds(messages: List["Message"]) -> List["Message"]:
    """``messages`` with every tool call answered exactly once, by ID, before the next turn.

    APIs that pair calls and results by ID (OpenAI Chat Completions and Responses) reject a
    request when a call is unanswered, an ID repeats, or a result names no open call. Saved
    histories break all three: an interrupt leaves calls unanswered plus a ``system`` result,
    providers that issue no IDs (older Gemini, Ollama, jobs) leave calls without one, and
    compaction can drop a call but keep its result. In this projection:

    * a call without an ID gets one, unique in the request and stable across requests;
    * a result without an ID is paired only with the single open call of its tool name;
    * a result that can't be paired (no open call, or ambiguous) becomes user text after the
      round, so its content stays visible and nothing is guessed;
    * calls still open when the next turn starts are answered with an "interrupted" result.

    Returns new ``Message`` objects; the inputs (``session.history``) are never mutated.
    """
    import dataclasses

    used = {p.tool_call_id for m in messages for p in m.parts if p.tool_call_id}
    seen: set = set()  # call IDs already sent in this request
    out: List[Message] = []
    pending: Dict[str, tuple] = {}  # open call id on the wire -> (tool name, id in history)
    orphans: List[MessagePart] = []

    def close_round() -> None:
        if pending:
            out.append(Message(role="tool", parts=[
                MessagePart(type="tool_result", tool_name=name, tool_call_id=cid,
                            tool_result=INTERRUPTED_RESULT)
                for cid, (name, _) in pending.items()]))
            pending.clear()
        if orphans:
            out.append(Message(role="user", parts=list(orphans)))
            orphans.clear()

    for index, message in enumerate(messages):
        if message.role == "tool":
            paired: List[MessagePart] = []
            for part in message.parts:
                if part.type != "tool_result":
                    continue
                if part.tool_call_id:
                    matches = [c for c, (_, original) in pending.items() if original == part.tool_call_id]
                else:
                    matches = [c for c, (name, _) in pending.items() if name == part.tool_name]
                if len(matches) == 1 or (part.tool_call_id and matches):
                    cid = matches[0]
                    pending.pop(cid)
                    paired.append(part if part.tool_call_id == cid
                                  else dataclasses.replace(part, tool_call_id=cid))
                    continue
                payload = part.tool_result
                if isinstance(payload, (dict, list)):
                    payload = tool_result_json(payload)
                orphans.append(MessagePart(
                    type="text", text=f"[Result of tool '{part.tool_name or 'tool'}']\n"
                                      f"{payload if payload is not None else ''}"))
                orphans.extend(MessagePart(type="media_input", media=m)
                               for m in (part.media_inputs or []))
            if paired:
                out.append(Message(role="tool", parts=paired))
            continue
        close_round()
        if message.role != "assistant":
            out.append(message)
            continue
        parts = []
        for number, part in enumerate(message.parts):
            if part.type == "tool_call":
                original = part.tool_call_id
                cid = original
                if not cid or cid in seen:
                    cid = f"call_mucli_{index}_{number}"
                    while cid in used or cid in seen:
                        cid += "_"
                    used.add(cid)
                    part = dataclasses.replace(part, tool_call_id=cid)
                seen.add(cid)
                pending[cid] = (part.tool_name or "", original)
            parts.append(part)
        out.append(Message(role=message.role, parts=parts)
                   if any(a is not b for a, b in zip(parts, message.parts)) else message)
    close_round()
    return out


@dataclass
class CacheHint:
    """Optional hint to the provider about which prompt content should be cached.

    Provider interpretation:
      * Gemini  — used to decide whether to create/reuse an explicit Context
                  Cache entry for the system prompt + early history.
      * OpenAI  — cache is automatic on stable prefixes; this is informational
                  and used to report cache-hit telemetry back via usage.
      * Anthropic — explicit breakpoints on the tools, the system prompt and the
                  history before the volatile tail (`volatile_tail_parts`), with
                  `ttl`; otherwise top-level automatic caching.
      * Ollama  — no request-level caching: the runner reuses the KV cache of the
                  longest matching prefix while the model stays loaded (the
                  `ollama_keep_alive` variable) and num_ctx doesn't change.
    """

    cache_system_prompt: bool = True
    cache_tools: bool = True
    cache_history_until_index: Optional[int] = None
    keep_alive_seconds: int = 600
    # Trailing parts of the last message that change on every request (mucli's
    # RUNTIME STATE block). Anthropic places its history cache breakpoint before
    # them, so the conversation prefix is written where the next request can read it.
    volatile_tail_parts: int = 0
    # Stable per-session key for providers that route prompt caches by key (OpenAI
    # prompt_cache_key). Empty = none.
    cache_key: str = ""
    # Anthropic cache lifetime for every breakpoint: "1h" or "5m" (the API default).
    # Empty = the API default.
    ttl: str = ""


@dataclass
class StreamEvent:
    """A single event yielded from `LLMProvider.stream()`.

    kinds:
      * text_delta             - partial assistant text (use `text`)
      * thinking_delta         - partial reasoning/thought (use `text`)
      * tool_call_start        - tool invocation began (use `tool_name`,
                                 `tool_call_id`)
      * tool_call_args_delta   - partial JSON chunk for tool args (use `text`)
      * tool_call_complete     - tool args finalized (use `tool_name`,
                                 `tool_args`, `tool_call_id`,
                                 optional `thought_signature`)
      * usage                  - token accounting (uses the int counters)
      * error                  - stream-side error (use `text` for message)
      * done                   - end of stream
    """

    kind: str
    text: Optional[str] = None
    tool_name: Optional[str] = None
    tool_call_id: Optional[str] = None
    tool_args: Optional[Dict[str, Any]] = None
    thought_signature: Optional[str] = None
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0
    # Prompt-cache breakdown (Anthropic: cache_read_input_tokens /
    # cache_creation_input_tokens). 0 when the provider has no such split.
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    # Provider-reported timings in seconds (Ollama: load, prompt_eval, eval). Empty when
    # the provider reports none.
    timings: Dict[str, float] = field(default_factory=dict)


def prompt_tokens_total(
    input_tokens: int, cache_read_tokens: int = 0, cache_creation_tokens: int = 0
) -> int:
    """The FULL prompt size the provider actually processed this call.

    Providers disagree on what ``input_tokens`` means: OpenAI's
    ``prompt_tokens`` and our Anthropic adapter already include the cached
    subset, while a raw Anthropic usage block (and Ollama's
    ``prompt_eval_count``) report only the uncached delta. If the reported
    input already covers the cache counters it is the total; otherwise the
    cache counters are additive.
    """
    inp = max(0, int(input_tokens or 0))
    cache = max(0, int(cache_read_tokens or 0)) + max(0, int(cache_creation_tokens or 0))
    if cache <= 0:
        return inp
    return inp if inp >= cache else inp + cache


@dataclass
class ProviderResponse:
    text: str
    parts: List[MessagePart]
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    timings: Dict[str, float] = field(default_factory=dict)

    @property
    def prompt_tokens_total(self) -> int:
        """Full prompt tokens processed (cached + uncached); see
        :func:`prompt_tokens_total`."""
        return prompt_tokens_total(
            self.input_tokens, self.cache_read_tokens, self.cache_creation_tokens
        )


class LLMProvider(ABC):
    #: Where a request must keep provider replay data (``project_replay``).
    replay_scope: str = REPLAY_CURRENT_TURN

    def __init__(self, model_name: str = ""):
        self.name = ""
        self.model_name = model_name

    def model_capabilities(self) -> Dict[str, Any]:
        """Return live registry metadata for this provider/model.

        Imports are local to keep the provider contract independent from the
        optional pricing UI during module initialization.
        """
        from utils.model_pricing import resolve_model_capabilities

        return resolve_model_capabilities(self.name, self.model_name)

    def supported_input_modalities(self) -> tuple[str, ...]:
        value = self.model_capabilities().get("input_modalities") or ["text"]
        return tuple(str(item).lower() for item in value)

    def supports_input_modality(self, modality: str) -> bool:
        return str(modality or "").strip().lower() in self.supported_input_modalities()

    def supports_input_mime(self, mime_type: str, filename: str = "") -> bool:
        from utils.model_pricing import input_modality_for_mime

        modality = input_modality_for_mime(mime_type, filename)
        return self.supports_input_modality(modality)

    def native_media_request_limit(self) -> int:
        """Maximum aggregate inline media bytes MuCLI will place in a request."""
        return 20 * 1024 * 1024

    @abstractmethod
    def get_available_models(self) -> List[str]:
        """Returns a list of available model names for this provider."""

    def effective_context_window(
        self, model_name: Optional[str] = None
    ) -> Optional[int]:
        """Return the real input-context ceiling (in tokens) for the active
        model, or `None` if the provider can't determine it.

        The session compactor uses this to set its rolling budget. Returning
        `None` falls back to the user-set `context_token_limit` variable —
        which is fine for frontier API providers (Claude/Gemini/OpenAI) but
        wrong for Ollama, where every model has a much smaller real window
        (often 4k-32k) than the harness default of 256k.

        Implementations should cache the result per model_name since this is
        called once per turn.
        """
        return None

    def effective_response_reserve(
        self, model_name: Optional[str] = None
    ) -> Optional[int]:
        """Return the number of tokens the compactor should reserve in the
        context window for the model's response, or `None` if the provider
        doesn't have a configured output cap.

        For Ollama this maps to `num_predict`; for OpenAI to `max_tokens` /
        `max_completion_tokens`; for Gemini to `maxOutputTokens`. When the
        provider returns `None` the session falls back to the user-set
        `response_token_reserve` variable.

        Implementations should NOT return raw "unlimited" sentinels like -1;
        return a sane positive integer or `None`.
        """
        return None

    def compaction_safety_factor(self) -> float:
        """Multiplier the session compactor uses to leave headroom for
        tokenizer drift between the harness's cl100k_base estimate and the
        provider's real tokenizer.

        The compactor targets ``context_limit / safety_factor`` so it fires
        before the *real* token count (which the harness can only estimate)
        overflows the window. ``1.0`` means the cl100k estimate is trusted
        verbatim — correct for providers whose tokenizer matches cl100k_base
        (or that report true ``input_tokens`` the compactor can rely on).
        Ollama overrides this: its models use model-specific BPE tokenizers
        that can under-count vs cl100k by ~2x+, and its streamed
        ``prompt_eval_count`` only reflects the non-cached prompt delta (not
        the full prompt), so neither available signal is safe to trust at
        the wire. See ``mu/session/budgets.resolve_context_limit``.
        """
        return 1.0

    @abstractmethod
    def generate(
        self,
        messages: List[Message],
        system_prompt: Optional[str] = None,
        thinking: bool = False,
        tools: Optional[List[ToolDefinition]] = None,
    ) -> ProviderResponse:
        """Send the standardized conversation history to the LLM (non-streaming)."""

    def stream(
        self,
        messages: List[Message],
        system_prompt: Optional[str] = None,
        thinking: bool = False,
        tools: Optional[List[ToolDefinition]] = None,
        cache_hint: Optional[CacheHint] = None,
        reasoning_effort: Optional[str] = None,
    ) -> Iterator[StreamEvent]:
        """Stream events as they arrive.

        Default implementation synthesizes events from `generate()` so any
        provider (including the fakes used in tests) gets a working stream
        for free. Real providers override this to yield deltas in real time.
        Subclasses that do so should also have `generate()` simply drain
        `stream()` via `drain_stream()`.

        The `cache_hint` and `reasoning_effort` kwargs are not forwarded to
        `generate()` here because most legacy subclasses do not accept them.
        Real streaming providers override this method and honor them directly.
        """

        response = self.generate(
            messages=messages,
            system_prompt=system_prompt,
            thinking=thinking,
            tools=tools,
        )
        if response.text:
            yield StreamEvent(kind="text_delta", text=response.text)
        # The default wrapper has the full tool call up front, so it emits only
        # `tool_call_complete`. Real streaming providers emit both
        # `tool_call_start` and `tool_call_complete` so live UIs can show the
        # call before its args have finished arriving.
        for part in response.parts:
            if part.type == "tool_call":
                yield StreamEvent(
                    kind="tool_call_complete",
                    tool_name=part.tool_name,
                    tool_args=part.tool_args or {},
                    thought_signature=part.thought_signature,
                    tool_call_id=part.tool_call_id,
                )
        yield StreamEvent(
            kind="usage",
            input_tokens=response.input_tokens,
            output_tokens=response.output_tokens,
            total_tokens=response.total_tokens,
            cached_tokens=response.cached_tokens,
            reasoning_tokens=response.reasoning_tokens,
            cache_read_tokens=getattr(response, "cache_read_tokens", 0) or 0,
            cache_creation_tokens=getattr(response, "cache_creation_tokens", 0) or 0,
        )
        yield StreamEvent(kind="done")

    def drain_stream(self, events: Iterable[StreamEvent]) -> ProviderResponse:
        """Accumulate stream events into a ProviderResponse.

        Streaming providers can use this to implement `generate()`:

            def generate(self, messages, ...):
                return self.drain_stream(self.stream(messages, ...))

        Tool-call delta chunks (`tool_call_args_delta`) are joined and parsed
        as JSON when `tool_call_complete` does not provide a finalized args
        dict. Out-of-order events are tolerated; final parts are emitted in
        the order tool calls first appeared.
        """

        import json as _json

        text_buf: List[str] = []
        ordered_call_ids: List[str] = []
        partial_calls: Dict[str, Dict[str, Any]] = {}
        in_tok = out_tok = tot_tok = cached_tok = reasoning_tok = 0
        cache_read_tok = cache_create_tok = 0
        timings: Dict[str, float] = {}

        for ev in events:
            if ev.kind == "text_delta" and ev.text:
                text_buf.append(ev.text)
            elif ev.kind == "tool_call_start":
                cid = ev.tool_call_id or f"call_{len(ordered_call_ids)}"
                if cid not in partial_calls:
                    partial_calls[cid] = {
                        "name": ev.tool_name,
                        "args_chunks": [],
                        "args": None,
                        "signature": ev.thought_signature,
                    }
                    ordered_call_ids.append(cid)
                else:
                    if ev.tool_name and not partial_calls[cid]["name"]:
                        partial_calls[cid]["name"] = ev.tool_name
            elif ev.kind == "tool_call_args_delta":
                cid = ev.tool_call_id
                if cid is None:
                    if ordered_call_ids:
                        cid = ordered_call_ids[-1]
                    else:
                        continue
                if cid not in partial_calls:
                    partial_calls[cid] = {
                        "name": ev.tool_name,
                        "args_chunks": [],
                        "args": None,
                        "signature": ev.thought_signature,
                    }
                    ordered_call_ids.append(cid)
                if ev.text:
                    partial_calls[cid]["args_chunks"].append(ev.text)
                if ev.tool_name and not partial_calls[cid]["name"]:
                    partial_calls[cid]["name"] = ev.tool_name
            elif ev.kind == "tool_call_complete":
                cid = ev.tool_call_id or f"call_{len(ordered_call_ids)}"
                if cid not in partial_calls:
                    partial_calls[cid] = {
                        "name": ev.tool_name,
                        "args_chunks": [],
                        "args": ev.tool_args or {},
                        "signature": ev.thought_signature,
                    }
                    ordered_call_ids.append(cid)
                else:
                    if ev.tool_args is not None:
                        partial_calls[cid]["args"] = ev.tool_args
                    if ev.tool_name:
                        partial_calls[cid]["name"] = ev.tool_name
                    if ev.thought_signature:
                        partial_calls[cid]["signature"] = ev.thought_signature
            elif ev.kind == "usage":
                in_tok = ev.input_tokens or in_tok
                out_tok = ev.output_tokens or out_tok
                tot_tok = ev.total_tokens or tot_tok
                cached_tok = ev.cached_tokens or cached_tok
                reasoning_tok = ev.reasoning_tokens or reasoning_tok
                cache_read_tok = (getattr(ev, "cache_read_tokens", 0) or 0) or cache_read_tok
                cache_create_tok = (
                    (getattr(ev, "cache_creation_tokens", 0) or 0) or cache_create_tok
                )
                timings = dict(getattr(ev, "timings", None) or {}) or timings
            # 'error' and 'done' are signalling-only here. Callers wanting
            # to react to them should consume the stream directly.

        text = "".join(text_buf)
        parts: List[MessagePart] = []
        if text:
            parts.append(MessagePart(type="text", text=text))
        for cid in ordered_call_ids:
            call = partial_calls[cid]
            args = call["args"]
            if args is None:
                joined = "".join(call["args_chunks"]).strip()
                if joined:
                    try:
                        args = _json.loads(joined)
                    except Exception:
                        args = {"_raw": joined}
                else:
                    args = {}
            parts.append(
                MessagePart(
                    type="tool_call",
                    tool_name=call["name"],
                    tool_args=args if isinstance(args, dict) else {"_value": args},
                    thought_signature=call["signature"],
                    tool_call_id=cid,
                )
            )
        return ProviderResponse(
            text=text,
            parts=parts,
            input_tokens=in_tok,
            output_tokens=out_tok,
            total_tokens=tot_tok or (in_tok + out_tok),
            cached_tokens=cached_tok,
            reasoning_tokens=reasoning_tok,
            cache_read_tokens=cache_read_tok,
            cache_creation_tokens=cache_create_tok,
            timings=timings,
        )

    @abstractmethod
    def upload_file(self, file_path: str, mime_type: str) -> Optional[FileReference]:
        """Upload a file to the provider's storage mechanism (if required)."""

    def clone_for_child(self) -> "LLMProvider":
        """Return a provider instance for a spawned sub-agent.

        Sub-agents run on background threads and may override ``model_name``;
        the default shallow ``copy.copy`` gives each child its own
        ``model_name`` slot while sharing the underlying (thread-safe) HTTP
        client — eliminating the race where concurrent children clobbered a
        single shared ``model_name``. Providers that carry per-call mutable
        instance state beyond ``model_name`` should override this to copy
        that state safely.
        """
        import copy as _copy

        return _copy.copy(self)


__all__ = [
    "CacheHint",
    "FileReference",
    "ImageData",
    "MediaData",
    "LLMProvider",
    "Message",
    "MessagePart",
    "ProviderResponse",
    "StreamEvent",
    "ToolDefinition",
]
