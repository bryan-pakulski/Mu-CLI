import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { chatApi, type InterimItem } from '../api/chat';
import {
  sessionsApi,
  type SessionHistoryResponse,
  type SessionHistoryTurn,
  type TurnStats,
} from '../api/sessions';
import { subscribeToEvents, type SSESubscription } from '../api/sse';
import { queueIfOffline, useConnectionStore } from '../store/connection';
import { useContextFillStore } from '../store/contextFill';
import { revisionToken } from '../api/offlineQueue';
import { isPlanModeBlocked, refreshPlanMode } from '../api/planMode';
import { inlineMediaKind, type ArtifactDescriptor } from '../api/artifacts';
import type { AttachmentDescriptor } from '../api/attachments';
import type { ToolCallView } from '../ui/ToolCard';
import type { TurnReceipt } from '../api/modeState';
import { typedText } from '../api/typedText';

const SESSION_POLL_MS = 5000;
// Initial window size — the latest N turns to load on session open.
// Kept small to avoid OOM on mid-range Android; older turns load on demand
// via loadOlderHistory() (sliding window) when the user scrolls up.
const MOBILE_HISTORY_TURN_LIMIT = 80;
const MOBILE_HISTORY_CHECKPOINT_BATCH = 5;
const MOBILE_HISTORY_CHECKPOINT_SCAN_PAGES = 6;
// Default-mode turn receipts kept for the open session (the server keeps 60).
const MAX_TURN_RECEIPTS = 60;
// Sessions whose last transcript stays in memory, so returning to one shows it at once.
const TRANSCRIPT_CACHE_SESSIONS = 6;
// A stream's `hello` this soon after a finished history load has nothing new to reconcile.
const HISTORY_FRESH_MS = 3000;

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'visualization' | 'subagent_panel' | 'collapse' | 'tool' | 'command';
  text: string;
  turnId?: string;
  /** Durable server turn index; user messages sharing it are one checkpoint. */
  historyIndex?: number;
  streaming?: boolean;
  origin?: 'history' | 'local' | 'stream';
  artifact?: ArtifactDescriptor;
  subagents?: LiveSubagent[];
  subagentBatchId?: string;
  attachments?: AttachmentDescriptor[];
  childTurns?: ChatMessage[];
  collapseOpen?: boolean;
  collapseLive?: boolean;
  /** The turn's footprint: on its prompt, and on the activity row that summarises it. */
  stats?: TurnStats;
  handoff?: 'entering' | 'leaving';
  /** Tool invocation shown as a Wash ToolCard (role 'tool'). */
  tool?: ToolCallView;
  /** A command the user ran (role 'command'): what was run and what it returned. */
  command?: CommandRun;
}

export interface CommandRun {
  input: string;
  running: boolean;
  ok: boolean;
  message: string;
  /** Output shown monospaced (stdout/stderr or a list). */
  output: string;
}

/** The row for a command's result: the server's message, or its stdout/stderr/list as output. */
export function commandRun(input: string, result: unknown): CommandRun {
  const r = (result && typeof result === 'object' ? result : {}) as { ok?: unknown; message?: unknown; data?: Record<string, unknown> };
  const data = (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
  const lines = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  let output = '';
  if (data.stdout || data.stderr) output = [data.stdout, data.stderr].filter(Boolean).map(v => String(v).replace(/\n+$/, '')).join('\n');
  else if (Array.isArray(data.sessions)) output = lines(data.sessions).map(n => `${n === data.active ? '▸' : ' '} ${n}`).join('\n');
  else if (Array.isArray(data.folders) || Array.isArray(data.staged_files)) output = [...lines(data.folders), ...lines(data.staged_files)].join('\n');
  return { input, running: false, ok: !!r.ok, message: typeof r.message === 'string' ? r.message : '', output };
}

export interface LiveSubagentAction {
  seq: number;
  tool: string;
  detail: string;
  status: string;
  elapsed: number;
  at: number;
}

export interface LiveSubagent {
  task_id: string;
  batch_id: string;
  task: string;
  title: string;
  depth: number;
  model: string;
  specialist_key: string;
  status: string;
  tool_count: number;
  last_tool: string | null;
  elapsed: number;
  context_pct: number;
  iter: number;
  max_iter: number;
  tokens_in: number;
  summary: string;
  error: string | null;
  actions: LiveSubagentAction[];
  observed_at: number;
}

type StreamEvent = { kind: string; [key: string]: unknown };
type ActiveSessionState = { active?: boolean; is_busy?: boolean; external_active?: boolean; external_last_at?: number; revision?: number | string; plan_mode?: boolean };

function asInlineArtifact(value: unknown): ArtifactDescriptor | null {
  if (!value || typeof value !== 'object') return null;
  const artifact = value as ArtifactDescriptor;
  return typeof artifact.artifact_id === 'string' && (artifact.kind === 'visualization' || inlineMediaKind(artifact))
    ? artifact
    : null;
}

export function historyToMessages(turns: SessionHistoryTurn[]): ChatMessage[] {
  // Tool calls from history render as settled ToolCards; a later tool_result
  // part (in its own `tool` turn) fills in the preview of the oldest call of
  // the same name still waiting for one.
  const awaitingResult: ChatMessage[] = [];
  // MUCLI_MOBILE_VISUALIZATION_HISTORY_V1: tool-result turns can contain durable visualization
  // descriptors even when their role is `tool`. Preserve those cards while
  // continuing to render ordinary text only for user/assistant turns.
  return turns.flatMap(turn => {
    const messageRole = turn.role === 'user' || turn.role === 'assistant'
      ? turn.role as 'user' | 'assistant'
      : null;
    const messages: ChatMessage[] = [];
    let pendingText: string[] = [];
    const pendingAttachments: AttachmentDescriptor[] = [];
    let partIndex = 0;
    const flushText = () => {
      const joined = pendingText.join('\n\n').trim();
      const text = messageRole === 'user' ? typedText(joined) : joined;
      pendingText = [];
      if (!messageRole || !text) return;
      messages.push({
        id: `history-${turn.index}-${partIndex++}`,
        role: messageRole,
        text,
        historyIndex: turn.index,
        streaming: false,
        origin: 'history',
        attachments: messageRole === 'user' ? [...pendingAttachments] : undefined,
        stats: messageRole === 'user' ? turn.stats : undefined,
      });
    };

    for (const part of turn.parts) {
      if (part.type === 'text' && typeof part.text === 'string') {
        if (messageRole) pendingText.push(String(part.text));
        continue;
      }
      if (
        messageRole === 'user'
        && part.type === 'attachment'
        && part.attachment
        && typeof part.attachment === 'object'
      ) {
        pendingAttachments.push(part.attachment as AttachmentDescriptor);
        continue;
      }
      if (part.type === 'tool_call' && typeof part.tool_name === 'string') {
        flushText();
        const toolMessage: ChatMessage = {
          id: `history-tool-${turn.index}-${partIndex++}`,
          role: 'tool',
          text: '',
          streaming: false,
          origin: 'history',
          tool: { id: `history-tool-${turn.index}-${partIndex}`, name: part.tool_name, args: part.tool_args, status: 'done' },
        };
        messages.push(toolMessage);
        awaitingResult.push(toolMessage);
        continue;
      }
      if (part.type === 'tool_result' && typeof part.preview === 'string') {
        const name = typeof part.tool_name === 'string' ? part.tool_name : '';
        const index = awaitingResult.findIndex(message => !name || message.tool?.name === name);
        if (index >= 0) {
          const [owner] = awaitingResult.splice(index, 1);
          if (owner.tool) owner.tool = { ...owner.tool, result: part.preview };
        }
      }
      const artifact = asInlineArtifact(part.artifact);
      if (part.type === 'subagent_panel' && Array.isArray(part.agents)) {
        flushText();
        const agents = part.agents
          .map(value => subagentFromEvent(value as StreamEvent))
          .filter((value): value is LiveSubagent => Boolean(value));
        if (agents.length > 0) {
          const batchId = typeof part.batch_id === 'string'
            ? part.batch_id
            : (agents[0].batch_id || agents[0].task_id);
          messages.push({
            id: `subagent-${batchId}`,
            role: 'subagent_panel',
            text: '',
            streaming: false,
            origin: 'history',
            subagents: agents,
            subagentBatchId: batchId,
          });
        }
        continue;
      }
      if (!artifact) continue;
      flushText();
      messages.push({
        id: `visualization-${artifact.artifact_id}`,
        role: 'visualization',
        text: '',
        streaming: false,
        origin: 'history',
        artifact,
      });
    }
    flushText();
    if (messageRole === 'user' && pendingAttachments.length > 0 && messages.length === 0) {
      messages.push({
        id: `history-${turn.index}-attachments`,
        role: 'user',
        text: '',
        historyIndex: turn.index,
        streaming: false,
        origin: 'history',
        attachments: [...pendingAttachments],
        stats: turn.stats,
      });
    }
    return messages;
  });
}

async function historyToMessagesCooperatively(
  turns: SessionHistoryTurn[],
  signal?: AbortSignal,
): Promise<ChatMessage[]> {
  const messages: ChatMessage[] = [];
  const batchSize = 8;
  for (let start = 0; start < turns.length; start += batchSize) {
    if (signal?.aborted) return [];
    messages.push(...historyToMessages(turns.slice(start, start + batchSize)));
    if (start + batchSize < turns.length) {
      // Let gestures, navigation, and incoming SSE deltas run between
      // conversion batches. A large history response must not monopolize
      // React Native's JS thread even though FlatList virtualizes its cells.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  }
  return messages;
}

/**
 * Fetch a backward history window containing five distinct user prompts.
 *
 * The server's limit is expressed in raw provider/tool turns, so one page can
 * legitimately contain no user turns. Keep scanning bounded pages until the
 * rail has a useful checkpoint batch or the start of history is reached.
 */
export async function fetchCheckpointHistory(
  sessionName: string,
  options: {
    beforeIndex?: number;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<SessionHistoryResponse> {
  const turnsByIndex = new Map<number, SessionHistoryTurn>();
  const checkpointIndexes = new Set<number>();
  let cursor = options.beforeIndex;
  let firstResponse: SessionHistoryResponse | null = null;
  let oldestResponse: SessionHistoryResponse | null = null;

  for (let page = 0; page < MOBILE_HISTORY_CHECKPOINT_SCAN_PAGES; page += 1) {
    const remaining = Math.max(1, MOBILE_HISTORY_CHECKPOINT_BATCH - checkpointIndexes.size);
    const response = await sessionsApi.getHistory(sessionName, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      limitTurns: MOBILE_HISTORY_TURN_LIMIT,
      beforeIndex: cursor,
      checkpointCount: remaining,
    });
    if (!firstResponse) firstResponse = response;
    oldestResponse = response;
    for (const turn of response.turns || []) {
      turnsByIndex.set(turn.index, turn);
      if (turn.role === 'user') checkpointIndexes.add(turn.index);
    }

    const nextCursor = response.start_index;
    if (
      checkpointIndexes.size >= MOBILE_HISTORY_CHECKPOINT_BATCH
      || !response.has_more
      || nextCursor == null
      || nextCursor <= 0
      || nextCursor === cursor
    ) break;
    cursor = nextCursor;
  }

  const base = firstResponse || {
    name: sessionName,
    turns: [],
    start_index: options.beforeIndex ?? 0,
    has_more: false,
  };
  return {
    ...base,
    turns: [...turnsByIndex.values()].sort((left, right) => left.index - right.index),
    start_index: oldestResponse?.start_index ?? base.start_index,
    has_more: oldestResponse?.has_more ?? false,
  };
}

function eventBelongsToSession(event: StreamEvent, activeSessionName: string | null): boolean {
  const eventSession = typeof event.session_name === 'string' ? event.session_name : null;
  return !eventSession || !activeSessionName || eventSession === activeSessionName;
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function isSubagentActive(status: string): boolean {
  return status === 'running' || status === 'stuck' || status === 'stall';
}

function mergeSubagentActions(
  existing: LiveSubagentAction[],
  event: StreamEvent,
): LiveSubagentAction[] {
  const incoming: Record<string, unknown>[] = [];
  if (Array.isArray(event.actions)) {
    incoming.push(...event.actions.filter(value => value && typeof value === 'object') as Record<string, unknown>[]);
  }
  if (event.action && typeof event.action === 'object') {
    incoming.push(event.action as Record<string, unknown>);
  }
  if (incoming.length === 0) return existing;
  const merged = new Map(existing.map(action => [action.seq, action]));
  for (const raw of incoming) {
    const seq = numberOr(raw.seq, 0);
    if (seq <= 0) continue;
    const previous = merged.get(seq);
    merged.set(seq, {
      seq,
      tool: typeof raw.tool === 'string' ? raw.tool : (previous?.tool || 'tool'),
      detail: typeof raw.detail === 'string' ? raw.detail : (previous?.detail || ''),
      status: typeof raw.status === 'string' ? raw.status : (previous?.status || 'running'),
      elapsed: numberOr(raw.elapsed, previous?.elapsed || 0),
      at: numberOr(raw.at, previous?.at || Date.now() / 1000),
    });
  }
  return [...merged.values()].sort((left, right) => left.seq - right.seq).slice(-100);
}

function subagentFromEvent(
  event: StreamEvent,
  existing?: LiveSubagent,
): LiveSubagent | null {
  const taskId = typeof event.task_id === 'string' ? event.task_id : existing?.task_id;
  if (!taskId) return null;
  const tokens = event.tokens && typeof event.tokens === 'object'
    ? event.tokens as Record<string, unknown>
    : null;
  const readString = (key: string, fallback: string) => (
    typeof event[key] === 'string' ? String(event[key]) : fallback
  );
  const readNullableString = (key: string, fallback: string | null) => (
    event[key] === null ? null : (typeof event[key] === 'string' ? String(event[key]) : fallback)
  );
  return {
    task_id: taskId,
    batch_id: readString('batch_id', existing?.batch_id || ''),
    task: readString('task', existing?.task || ''),
    title: readString('title', existing?.title || ''),
    depth: numberOr(event.depth, existing?.depth || 1),
    model: readString('model', existing?.model || ''),
    specialist_key: readString('specialist_key', existing?.specialist_key || ''),
    status: readString('status', existing?.status || 'running'),
    tool_count: numberOr(event.tool_count ?? event.tool_calls, existing?.tool_count || 0),
    last_tool: readNullableString('last_tool', existing?.last_tool || null),
    elapsed: numberOr(event.elapsed, existing?.elapsed || 0),
    context_pct: numberOr(event.context_pct, existing?.context_pct || 0),
    iter: numberOr(event.iter, existing?.iter || 0),
    max_iter: numberOr(event.max_iter, existing?.max_iter || 0),
    tokens_in: numberOr(event.tokens_in ?? tokens?.['in'], existing?.tokens_in || 0),
    summary: readString('summary', existing?.summary || ''),
    error: readNullableString('error', existing?.error || null),
    actions: mergeSubagentActions(existing?.actions || [], event),
    observed_at: Date.now(),
  };
}

// Collapse every completed exchange independently. Visualizations are timeline
// anchors: compact disclosures may form on either side, but an artifact card
// itself always remains top-level and in chronological order.
/** Mark the oldest running live tool card done (or failed when blocked). */
export function settleRunningTool(messages: ChatMessage[], result: string, failed: boolean): ChatMessage[] {
  let settled = false;
  const visit = (items: ChatMessage[]): ChatMessage[] => items.map(message => {
    if (settled) return message;
    if (message.role === 'collapse' && message.childTurns) {
      const childTurns = visit(message.childTurns);
      return settled ? { ...message, childTurns, collapseLive: childTurns.some(m => m.tool?.status === 'running') } : message;
    }
    if (message.role !== 'tool' || message.tool?.status !== 'running') return message;
    settled = true;
    const tool = message.tool;
    return {
      ...message,
      tool: {
        ...tool,
        status: failed ? 'failed' : 'done',
        result: result.length > 4000 ? `${result.slice(0, 4000)}…` : result,
        durationMs: tool.startedAt ? Date.now() - tool.startedAt : undefined,
      },
    };
  });
  const updated = visit(messages);
  return settled ? updated : messages;
}

function flattenCollapsedMessages(messages: ChatMessage[]): ChatMessage[] {
  const flattened: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === 'collapse') {
      flattened.push(...flattenCollapsedMessages(message.childTurns || []));
    } else {
      flattened.push(message);
    }
  }
  return flattened;
}

function isTimelineAnchor(message: ChatMessage): boolean {
  return message.role === 'visualization' || message.role === 'subagent_panel';
}

function upsertSubagentPanelMessage(
  messages: ChatMessage[],
  event: StreamEvent,
): ChatMessage[] {
  const taskId = typeof event.task_id === 'string' ? event.task_id : '';
  if (!taskId) return messages;
  const suppliedBatch = typeof event.batch_id === 'string' ? event.batch_id : '';
  let index = messages.findIndex(message => (
    message.role === 'subagent_panel'
    && (
      (suppliedBatch && message.subagentBatchId === suppliedBatch)
      || (message.subagents || []).some(agent => agent.task_id === taskId)
    )
  ));
  const currentPanel = index >= 0 ? messages[index] : null;
  const currentAgents = currentPanel?.subagents || [];
  const agentIndex = currentAgents.findIndex(agent => agent.task_id === taskId);
  const nextAgent = subagentFromEvent(event, agentIndex >= 0 ? currentAgents[agentIndex] : undefined);
  if (!nextAgent) return messages;
  const nextAgents = [...currentAgents];
  if (agentIndex >= 0) nextAgents[agentIndex] = nextAgent;
  else nextAgents.push(nextAgent);
  const batchId = suppliedBatch || currentPanel?.subagentBatchId || nextAgent.batch_id || taskId;
  const panel: ChatMessage = {
    id: currentPanel?.id || `subagent-${batchId}`,
    role: 'subagent_panel',
    text: '',
    streaming: nextAgents.some(agent => isSubagentActive(agent.status)),
    origin: currentPanel?.origin || 'stream',
    subagents: nextAgents,
    subagentBatchId: batchId,
  };
  const updated = [...messages];
  if (index >= 0) updated[index] = panel;
  else {
    index = updated.length;
    updated.push(panel);
  }
  return updated;
}

// One exchange reads: the prompt, one activity row holding everything the agent
// did (tool calls, interim answers) with its time/tokens/cost, the visualizations
// and sub-agent panels it produced, then its latest answer. Flattening keeps
// chronology: a retired answer lands after the older activity and before newer calls.
function layoutExchange(user: ChatMessage, items: ChatMessage[], open: Map<string, boolean>): ChatMessage[] {
  let final: ChatMessage | null = null;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].role === 'assistant' && items[i].text.trim()) { final = items[i]; break; }
  }
  const activity: ChatMessage[] = [];
  const anchors: ChatMessage[] = [];
  const tail: ChatMessage[] = [];
  for (const message of items) {
    if (message === final) continue;
    // A command the user ran is not the agent's work: it stays visible after the exchange.
    if (message.role === 'command' || (message.role === 'assistant' && message.streaming && !message.text.trim())) tail.push(message);
    else if (isTimelineAnchor(message)) anchors.push(message);
    else activity.push(message);
  }
  const out: ChatMessage[] = [];
  if (activity.length || user.stats) {
    const id = `activity-${user.id}`;
    out.push({
      id,
      role: 'collapse',
      text: '',
      childTurns: activity,
      stats: user.stats,
      collapseOpen: open.get(id) ?? false,
      collapseLive: activity.some(m => m.tool?.status === 'running'),
    });
  }
  out.push(...anchors);
  if (final) out.push(final);
  out.push(...tail);
  return out;
}

function openStates(messages: ChatMessage[]): Map<string, boolean> {
  return new Map(messages.filter(m => m.role === 'collapse').map(m => [m.id, Boolean(m.collapseOpen)]));
}

export function groupIntermediateTurns(
  messages: ChatMessage[],
  previous: ChatMessage[] = messages,
): ChatMessage[] {
  const open = openStates([...previous, ...messages]);
  // Pages can overlap: one message (a card above all) is kept once, so list keys stay unique.
  const seen = new Set<string>();
  const source = flattenCollapsedMessages(messages).filter(message => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
  const grouped: ChatMessage[] = [];
  let index = 0;
  while (index < source.length && source[index].role !== 'user') index += 1;
  // A page can start mid-exchange, before its prompt has loaded: its tools still fold into an
  // activity row (keyed on the first message), and join the real exchange once older history loads.
  if (index > 0) {
    const lead: ChatMessage = { id: `lead-${source[0].id}`, role: 'user', text: '' };
    grouped.push(...layoutExchange(lead, source.slice(0, index), open));
  }
  while (index < source.length) {
    const user = source[index];
    let next = index + 1;
    while (next < source.length && source[next].role !== 'user') next += 1;
    grouped.push(user, ...layoutExchange(user, source.slice(index + 1, next), open));
    index = next;
  }
  return grouped;
}

// Live: re-lay the exchange in flight so new activity joins its row and the
// latest answer stays last.
function layoutLive(messages: ChatMessage[]): ChatMessage[] {
  let userIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') { userIndex = index; break; }
  }
  if (userIndex < 0) return messages;
  const tail = messages.slice(userIndex + 1);
  const items = flattenCollapsedMessages(tail).map(message => ({ ...message, handoff: undefined }));
  return [...messages.slice(0, userIndex + 1), ...layoutExchange(messages[userIndex], items, openStates(tail))];
}

// Pure whole-turn eviction helper retained for callers that need a bounded
// offline snapshot. Interactive checkpoint history intentionally does not
// use it: every exposed dot must remain a valid navigation target.
// Keeps the
// oldest `maxHistoryMessages` history-origin messages and drops the rest
// (newest first eviction); live/stream messages always survive. Returns the
// trimmed array plus the server index the forward cursor should point at
// (null when nothing was evicted). History ids are `history-{turnIndex}-...`
// so the newest surviving history message names the eviction boundary.
export function applyHistoryWindowEviction(
  messages: ChatMessage[],
  options: {
    maxHistoryMessages: number;
  },
): { messages: ChatMessage[]; forwardCursor: number | null } {
  const { maxHistoryMessages } = options;
  const parseTurnIndex = (message: ChatMessage): number | null => {
    const parsed = /^history-(\d+)-/.exec(message.id);
    return parsed ? Number(parsed[1]) : null;
  };

  const historyIndexes: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].origin === 'history') historyIndexes.push(index);
  }
  if (historyIndexes.length <= maxHistoryMessages) {
    // Nothing evicted. Report the index after the newest retained turn.
    if (historyIndexes.length === 0) return { messages, forwardCursor: null };
    const lastTurn = parseTurnIndex(messages[historyIndexes[historyIndexes.length - 1]]);
    // Without a parseable id we can't know whether newer content exists;
    // null keeps any armed cursor as-is (caller decides).
    return { messages, forwardCursor: lastTurn === null ? null : lastTurn + 1 };
  }

  // Round-45 F8: evict WHOLE server turns, never a partial turn. The old
  // message-count slice could split a multi-part turn — half its parts
  // evicted, cursor set past the whole turn, and the evicted remainder
  // unrecoverable. Group history messages by parsed turn index and evict
  // the NEWEST complete turns until the kept history fits the budget
  // (a turn whose group crosses the budget is kept whole — it may push
  // the kept count slightly over, which is fine: the budget is a target).
  const groupsByTurn = new Map<number, number[]>();
  const turnOrder: number[] = [];
  for (const index of historyIndexes) {
    const turnIndex = parseTurnIndex(messages[index]);
    if (turnIndex === null) continue; // unparseable history ids are always kept
    if (!groupsByTurn.has(turnIndex)) {
      groupsByTurn.set(turnIndex, []);
      turnOrder.push(turnIndex);
    }
    groupsByTurn.get(turnIndex)!.push(index);
  }
  // Walk turns OLDEST-first, keeping complete turns while the count stays
  // within budget; the FIRST turn that would cross the budget starts the
  // evicted tail. A turn is never split — it is kept whole or evicted whole.
  let keptCount = 0;
  let evictFromOrder = turnOrder.length;
  for (let position = 0; position < turnOrder.length; position += 1) {
    const group = groupsByTurn.get(turnOrder[position])!;
    if (position > 0 && keptCount + group.length > maxHistoryMessages) {
      evictFromOrder = position;
      break;
    }
    keptCount += group.length;
    evictFromOrder = position + 1;
  }
  const evictedSet = new Set<number>();
  for (let position = evictFromOrder; position < turnOrder.length; position += 1) {
    for (const index of groupsByTurn.get(turnOrder[position])!) {
      evictedSet.add(index);
    }
  }
  // Everything NOT in evictedSet survives — live/stream messages were never
  // added to it, so they always survive.
  const result = messages.filter((_, index) => !evictedSet.has(index));

  // Forward cursor: server index AFTER the newest wholly-KEPT turn. Every
  // evicted turn is complete, so reloading from this cursor can never
  // re-fetch half a turn or skip evicted parts.
  const newestKeptOrder = evictFromOrder - 1;
  if (newestKeptOrder < 0) return { messages: result, forwardCursor: null };
  const newestKeptTurn = turnOrder[newestKeptOrder];
  return {
    messages: result,
    forwardCursor: newestKeptTurn == null ? null : newestKeptTurn + 1,
  };
}

function prepareForAssistantTurn(
  messages: ChatMessage[],
  turnId: string,
): ChatMessage[] {
  // The same array when nothing needs retiring: most deltas change one message only.
  if (!messages.some(message => message.role === 'assistant' && message.streaming && message.turnId !== turnId)) return messages;
  const retired = messages.map(message =>
    message.role === 'assistant'
    && message.streaming
    && message.turnId !== turnId
      ? { ...message, streaming: false }
      : message
  );
  return retired;
}

type CachedTranscript = { messages: ChatMessage[]; hasMore: boolean; oldestIndex: number | null };

// The last transcript of recently open sessions (newest last). Memory only: the server stays
// the source of truth and every restore is reconciled against it in the background.
const transcriptCache = new Map<string, CachedTranscript>();
let transcriptCacheServer: string | null = null;

/** The cache belongs to one server: a session name on another server is another conversation. */
function transcriptsFor(): Map<string, CachedTranscript> {
  const server = useConnectionStore.getState().baseUrl || null;
  if (server !== transcriptCacheServer) {
    transcriptCache.clear();
    transcriptCacheServer = server;
  }
  return transcriptCache;
}

function rememberTranscript(sessionName: string, messages: ChatMessage[], hasMore: boolean, oldestIndex: number | null) {
  transcriptsFor().delete(sessionName);
  if (messages.length === 0) return;
  // A live turn is not a durable fact: it is shown again from the stream or from history.
  const settle = (message: ChatMessage): ChatMessage => {
    const children = message.childTurns?.some(child => child.streaming || child.handoff)
      ? message.childTurns.map(settle)
      : message.childTurns;
    return message.streaming || message.handoff || message.collapseLive || children !== message.childTurns
      ? { ...message, streaming: false, handoff: undefined, collapseLive: false, childTurns: children }
      : message;
  };
  transcriptCache.set(sessionName, { messages: messages.map(settle), hasMore, oldestIndex });
  while (transcriptCache.size > TRANSCRIPT_CACHE_SESSIONS) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest === undefined) break;
    transcriptCache.delete(oldest);
  }
}

/** Forget cached transcripts: one session's (deleted, unloaded), or all (another server). */
export function forgetTranscripts(sessionName?: string): void {
  if (sessionName === undefined) transcriptCache.clear();
  else transcriptCache.delete(sessionName);
}

const subagentShown = (key: string, value: unknown) => (key === 'observed_at' ? undefined : value);

/** What a history message shows, apart from its id: equal means the row needs no update. */
function sameHistoryRow(prev: ChatMessage | undefined, next: ChatMessage): boolean {
  return !!prev
    && prev.origin === 'history'
    && prev.role === next.role
    && prev.text === next.text
    && prev.historyIndex === next.historyIndex
    && prev.tool?.name === next.tool?.name
    && prev.tool?.result === next.tool?.result
    && prev.artifact?.artifact_id === next.artifact?.artifact_id
    && prev.subagentBatchId === next.subagentBatchId
    && (prev.attachments?.length || 0) === (next.attachments?.length || 0)
    && JSON.stringify(prev.stats ?? null) === JSON.stringify(next.stats ?? null)
    // `observed_at` is when the phone read the agent, not something it shows.
    && JSON.stringify(prev.subagents ?? null, subagentShown) === JSON.stringify(next.subagents ?? null, subagentShown);
}

export function useChatSession(activeSessionName: string | null) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Interim messages: sent while the model works, waiting to join the turn at its next step.
  const [queued, setQueuedState] = useState<InterimItem[]>([]);
  const queuedRef = useRef<InterimItem[]>([]);
  const setQueued = useCallback((next: InterimItem[] | ((current: InterimItem[]) => InterimItem[])) => {
    queuedRef.current = typeof next === 'function' ? next(queuedRef.current) : next;
    setQueuedState(queuedRef.current);
  }, []);
  const [streaming, setStreaming] = useState(false);
  const [waitingForFirstToken, setWaitingForFirstToken] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  // The transcript on screen came from memory and is being reconciled; nothing to wait for.
  const [historyCached, setHistoryCached] = useState(false);
  // 0..1 through the first load of a session: request, then converting turns.
  const [historyProgress, setHistoryProgress] = useState(0);
  const [activityLabel, setActivityLabel] = useState('Thinking');
  const [sseConnected, setSseConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reconnectKey, setReconnectKey] = useState(0);
  const [artifactRevision, setArtifactRevision] = useState(0);
  // MUCLI_SLIDING_WINDOW_V1: track whether older turns exist on the server
  // and whether a backward-pagination request is in flight. Mobile ChatScreen
  // triggers loadOlderHistory when the user scrolls near the top.
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // Default-mode turn receipts (modes_v2.md §4.1) from `turn_receipt` events, for this session.
  const [receipts, setReceipts] = useState<TurnReceipt[]>([]);

  const subscriptionRef = useRef<SSESubscription | null>(null);
  const messageIdRef = useRef(0);
  const seenAssistantTurnsRef = useRef(new Set<string>());
  const liveToolSeqRef = useRef(0);
  const messagesRef = useRef<ChatMessage[]>([]);
  const busyRef = useRef(false);
  const sseConnectedRef = useRef(false);
  // A reload that waits for streaming answer text to end (resyncLive), and whether this
  // session's stream has opened before (a later open is a reconnect).
  const resyncPendingRef = useRef(false);
  const streamOpenedRef = useRef(false);
  const lastSessionRef = useRef<string | null>(null);
  const historyHydratedRef = useRef<string | null>(null);
  const historyRequestRef = useRef<{ sessionName: string; promise: Promise<void> } | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);
  const olderHistoryAbortRef = useRef<AbortController | null>(null);
  const stateAbortRef = useRef<AbortController | null>(null);
  const externalWriteAtRef = useRef(0);
  const completionProbeRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Fallback: if history_refresh doesn't arrive within 3s after
  // turn_complete, force a history reload. Safety net for server
  // bugs or network issues that drop the event.
  const historyFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // MUCLI_SLIDING_WINDOW_V1: the absolute server index of the oldest turn
  // currently in the messages array. Used as the `before_index` cursor for
  // backward pagination. Reset on session change / full reload.
  const oldestLoadedIndexRef = useRef<number | null>(null);
  const loadingOlderRef = useRef(false);
  const hasMoreRef = useRef(false);
  // When the open session's history last finished loading.
  const historyLoadedRef = useRef<{ sessionName: string; at: number } | null>(null);
  // Round-44 F5: coalesced streaming deltas — pending text + flush cadence.
  const pendingDeltaRef = useRef<{ turnId: string; text: string; first: boolean } | null>(null);
  const deltaFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    sseConnectedRef.current = sseConnected;
  }, [sseConnected]);

  useEffect(() => {
    hasMoreRef.current = hasMore;
  }, [hasMore]);

  const nextId = useCallback((prefix: string) => {
    messageIdRef.current += 1;
    return `${prefix}-${Date.now().toString(36)}-${messageIdRef.current}`;
  }, []);

  const appendUserMessage = useCallback((text: string, origin: 'local' | 'stream', attachments: AttachmentDescriptor[] = []) => {
    text = typedText(text);
    setMessages(current => {
      const last = current[current.length - 1];
      if (origin === 'stream' && last?.role === 'user' && last.text === text && last.origin === 'local') {
        const updated = [...current];
        updated[updated.length - 1] = { ...last, origin: 'stream' };
        return updated;
      }
      return [...current, {
        id: nextId('user'),
        role: 'user',
        text,
        streaming: false,
        origin,
        attachments,
      }];
    });
  }, [nextId]);

  // Commands never start a model turn: one row, running until its result arrives.
  const startCommand = useCallback((input: string) => {
    setMessages(current => (current.some(m => m.role === 'command' && m.command?.running && m.command.input === input)
      ? current
      : [...current, { id: nextId('cmd'), role: 'command', text: input, command: { input, running: true, ok: true, message: '', output: '' } }]));
  }, [nextId]);

  const finishCommand = useCallback((input: string, run: CommandRun) => {
    setMessages(current => {
      const flat = flattenCollapsedMessages(current);
      const pending = [...flat].reverse().find(m => m.role === 'command' && m.command?.running && m.command.input === input);
      if (!pending) return [...current, { id: nextId('cmd'), role: 'command', text: input, command: run }];
      return current.map(m => (m.id === pending.id ? { ...m, command: run } : m));
    });
  }, [nextId]);

  const scheduleAssistantHandoff = useCallback((turnId: string) => {
    if (handoffTimerRef.current) clearTimeout(handoffTimerRef.current);
    handoffTimerRef.current = setTimeout(() => {
      handoffTimerRef.current = null;
      setMessages(current => layoutLive(current));
    }, 260);
  }, []);

  // Round-44 F5: streaming deltas are coalesced. Each SSE delta used to
  // run prepareForAssistantTurn (full .map), a findIndex, and a full array
  // copy — O(loaded history) per token, with a new array identity per token
  // forcing FlatList reconciliation every frame. Deltas now accumulate in
  // a ref and flush to React state at a fixed 32ms cadence (and on turn
  // end), so a 200k-message session pays O(1) amortized per token instead
  // of O(n).
  const flushPendingDeltas = useCallback(() => {
    if (deltaFlushTimerRef.current) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    const pending = pendingDeltaRef.current;
    if (!pending) return;
    pendingDeltaRef.current = null;
    const { turnId, text, first } = pending;
    setMessages(current => {
      const prepared = prepareForAssistantTurn(current, turnId);
      const index = prepared.findIndex(
        message => message.role === 'assistant' && message.turnId === turnId,
      );
      if (index >= 0) {
        const updated = [...prepared];
        updated[index] = {
          ...updated[index],
          text: updated[index].text + text,
          streaming: true,
          origin: 'stream',
          handoff: first ? 'entering' : updated[index].handoff,
        };
        return updated;
      }
      let lastUserIndex = -1;
      for (let scan = prepared.length - 1; scan >= 0; scan -= 1) {
        if (prepared[scan].role === 'user') { lastUserIndex = scan; break; }
      }
      const previousMarked = first
        ? prepared.map((message, messageIndex) => (
          messageIndex > lastUserIndex
          && message.role === 'assistant'
          && !message.streaming
          && message.text.trim().length > 0
            ? { ...message, handoff: 'leaving' as const }
            : message
        ))
        : prepared;
      return [...previousMarked, {
        id: nextId('assistant'),
        role: 'assistant',
        text,
        turnId,
        streaming: true,
        origin: 'stream',
        handoff: first ? 'entering' : undefined,
      }];
    });
    if (first) scheduleAssistantHandoff(turnId);
  }, [nextId, scheduleAssistantHandoff]);

  const appendAssistantDelta = useCallback((turnId: string, delta: string) => {
    if (!delta) return;
    const safeTurnId = turnId || 'active-turn';
    const firstDelta = !seenAssistantTurnsRef.current.has(safeTurnId);
    seenAssistantTurnsRef.current.add(safeTurnId);
    const pending = pendingDeltaRef.current;
    if (pending && pending.turnId === safeTurnId) {
      pending.text += delta;
    } else {
      if (pending) flushPendingDeltas();
      pendingDeltaRef.current = { turnId: safeTurnId, text: delta, first: firstDelta };
    }
    if (!deltaFlushTimerRef.current) {
      deltaFlushTimerRef.current = setTimeout(() => {
        deltaFlushTimerRef.current = null;
        flushPendingDeltas();
      }, 32);
    }
  }, [flushPendingDeltas]);

  const finalizeAssistant = useCallback((turnId: string) => {
    setMessages(current => current.map(message =>
      message.role === 'assistant' && message.turnId === turnId
        ? { ...message, streaming: false }
        : message,
    ));
  }, []);

  const upsertSubagent = useCallback((event: StreamEvent) => {
    setMessages(current => upsertSubagentPanelMessage(current, event));
  }, []);

  const replaceSubagentSnapshot = useCallback((event: StreamEvent) => {
    const children = Array.isArray(event.children)
      ? event.children.filter(value => value && typeof value === 'object') as StreamEvent[]
      : [];
    const active = children.filter(child => isSubagentActive(String(child.status || 'running')));
    if (active.length === 0) return;
    setMessages(current => active.reduce(
      (updated, child) => upsertSubagentPanelMessage(updated, child),
      current,
    ));
  }, []);

  const loadHistory = useCallback(async (preserveLive = true) => {
    if (!activeSessionName) {
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
      historyHydratedRef.current = null;
      setMessages([]);
      setHistoryLoading(false);
      return;
    }

    const inFlight = historyRequestRef.current;
    if (inFlight?.sessionName === activeSessionName) {
      await inFlight.promise;
      return;
    }

    const initialLoad = historyHydratedRef.current !== activeSessionName;
    if (initialLoad) {
      setHistoryLoading(true);
      setHistoryProgress(0.05);
    }

    olderHistoryAbortRef.current?.abort();
    olderHistoryAbortRef.current = null;
    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    const request = (async () => {
      try {
        // Show the latest page first, even when a long exchange fills it.
        // Older checkpoints can be loaded from the rail or by scrolling up.
        const response = await sessionsApi.getHistory(activeSessionName, {
          signal: controller.signal,
          timeoutMs: 15_000,
          limitTurns: MOBILE_HISTORY_TURN_LIMIT,
          checkpointCount: MOBILE_HISTORY_CHECKPOINT_BATCH,
        });
        if (controller.signal.aborted || lastSessionRef.current !== activeSessionName) return;
        const historyMessages = historyToMessages(response.turns || []);
        // Track the oldest loaded turn index for backward pagination.
        const oldestIdx = response.start_index ?? null;
        oldestLoadedIndexRef.current = oldestIdx;
        setHasMore(response.has_more ?? false);
        setMessages(current => {
          const hasLiveContent = current.some(message => message.origin !== 'history' || message.streaming);
          if (preserveLive && busyRef.current && hasLiveContent) return current;
          // Preserve existing message IDs where content matches so FlatList
          // keyExtractor returns stable keys → no cell remount → no scroll
          // jump. When a history_refresh arrives after a turn, the live
          // messages (origin: 'stream', id: 'assistant-xxx') are replaced by
          // history messages (id: 'history-N-N'). Without ID reuse, every
          // key changes → FlatList unmounts/remounts all cells → visible
          // "jumping up and down" effect.
          const currentFlat = flattenCollapsedMessages(current);
          // Fast path: identical history refresh → keep current array identity
          // so FlatList sees no change and does not re-render any cell. The
          // comparison is on the flat rows: `current` holds collapse rows, so
          // its own length never matches a tool-using history.
          const unchanged = currentFlat.length === historyMessages.length
            && historyMessages.every((next, index) => sameHistoryRow(currentFlat[index], next));
          if (unchanged) return current;
          const merged = historyMessages.map((next, index) => {
            const prev = currentFlat[index];
            if (!prev) return next;
            const contentMatches = prev.role === next.role
              && prev.text === next.text
              && (next.role === 'visualization'
                ? prev.artifact?.artifact_id === next.artifact?.artifact_id
                : (next.role === 'subagent_panel'
                  ? prev.subagentBatchId === next.subagentBatchId
                  : true));
            if (contentMatches) return { ...next, id: prev.id };
            return next;
          });
          return groupIntermediateTurns(merged, current);
        });
        historyHydratedRef.current = activeSessionName;
        historyLoadedRef.current = { sessionName: activeSessionName, at: Date.now() };
        if (initialLoad) setHistoryProgress(1);
        setError(null);
      } catch (historyError) {
        if (controller.signal.aborted) return;
        if (messagesRef.current.length === 0) {
          setError(`Could not load conversation: ${String(historyError)}`);
        }
      } finally {
        if (historyAbortRef.current === controller) {
          historyAbortRef.current = null;
          if (initialLoad) setHistoryLoading(false);
        }
      }
    })();

    historyRequestRef.current = { sessionName: activeSessionName, promise: request };
    try {
      await request;
    } finally {
      if (historyRequestRef.current?.promise === request) historyRequestRef.current = null;
    }
  }, [activeSessionName]);

  // MUCLI_SLIDING_WINDOW_V1: load older turns and prepend them to the
  // messages array. Called by ChatScreen when the user scrolls near the top.
  // Uses `before_index` = oldestLoadedIndexRef to request the page of turns
  // immediately older than what's currently loaded. The server returns
  // has_more + start_index so we can update the cursor.
  const loadOlderHistory = useCallback(async (): Promise<number> => {
    if (!activeSessionName || loadingOlderRef.current) return 0;
    const cursor = oldestLoadedIndexRef.current;
    if (cursor === null || cursor <= 0 || !hasMore) return 0;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    const controller = new AbortController();
    olderHistoryAbortRef.current = controller;
    try {
      const response = await fetchCheckpointHistory(activeSessionName, {
        signal: controller.signal,
        timeoutMs: 15_000,
        beforeIndex: cursor,
      });
      if (controller.signal.aborted || lastSessionRef.current !== activeSessionName) return 0;
      const olderMessages = await historyToMessagesCooperatively(
        response.turns || [],
        controller.signal,
      );
      if (controller.signal.aborted || lastSessionRef.current !== activeSessionName) return 0;
      const olderCheckpointCount = new Set(
        olderMessages
          .filter(message => message.role === 'user' && message.historyIndex != null)
          .map(message => message.historyIndex),
      ).size;
      const newOldest = response.start_index ?? null;
      oldestLoadedIndexRef.current = newOldest;
      setHasMore(response.has_more ?? false);
      if (olderMessages.length > 0) {
        setMessages(current => {
          return groupIntermediateTurns(
            [...olderMessages, ...flattenCollapsedMessages(current)],
            current,
          );
        });
      }
      return olderCheckpointCount;
    } catch {
      return 0;
    } finally {
      if (olderHistoryAbortRef.current === controller) olderHistoryAbortRef.current = null;
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [activeSessionName, hasMore]);

  const syncSessionState = useCallback(async () => {
    if (!activeSessionName) return;
    stateAbortRef.current?.abort();
    const controller = new AbortController();
    stateAbortRef.current = controller;
    try {
      const response = await sessionsApi.getActive(activeSessionName, {
        signal: controller.signal,
        timeoutMs: 8_000,
      }) as ActiveSessionState;
      if (controller.signal.aborted || lastSessionRef.current !== activeSessionName) return;
      // `external_active` is a short cross-process write pulse, not evidence
      // that an agent turn is still running. Only the server-owned busy event
      // controls the mobile generating state.
      const busy = Boolean(response.active && response.is_busy);
      // Plan mode rides on the same poll so the badge/strip follow `/plan`
      // typed on another surface even if the SSE event was missed.
      if (typeof response.plan_mode === 'boolean') {
        useConnectionStore.getState().setPlanMode(response.plan_mode);
      }
      const externalWriteAt = Number(response.external_last_at || 0);
      const sawExternalWrite = externalWriteAt > externalWriteAtRef.current;
      if (sawExternalWrite) externalWriteAtRef.current = externalWriteAt;
      // F11 (round-13): track the server-side session revision so offline
      // mutations can queue with If-Match CAS protection. Round-32b F4:
      // capture the token losslessly — number stays number, a decimal
      // string (revision > 2^53-1) passes through verbatim; Number()
      // would round 9007199254740993 to ...992 and CAS would never match.
      const stateRevision = revisionToken(response.revision);
      if (stateRevision !== null) {
        useConnectionStore.getState().setSessionRevision(stateRevision);
      }
      const wasBusy = busyRef.current;
      busyRef.current = busy;
      setStreaming(busy);

      if (busy) {
        const hasStreamingText = messagesRef.current.some(message =>
          message.role === 'assistant' && message.streaming && message.text.trim().length > 0,
        );
        if (!hasStreamingText) setWaitingForFirstToken(true);
        // Round-20 F46: reconciliation restored busy/streaming but only
        // replaced the activity label when SSE was disconnected — after a
        // 'Send failed' label was set (F42 path) with SSE still connected,
        // the UI showed a failed send while a server turn was actually
        // running. Busy is authoritative for the label whenever the
        // current label is a terminal failure marker.
        setActivityLabel(prev => (prev === 'Send failed' ? 'Thinking' : prev));
        if (!sseConnectedRef.current) setActivityLabel('Reconnecting');
      } else {
        setWaitingForFirstToken(false);
        setActivityLabel('Thinking');
        if (wasBusy && sseConnectedRef.current) {
          // SSE will deliver history_refresh; skip.
        } else if (sawExternalWrite || historyHydratedRef.current !== activeSessionName) {
          await loadHistory(false);
        }
      }
    } catch {
      if (controller.signal.aborted) return;
      if (busyRef.current) {
        setStreaming(true);
        setWaitingForFirstToken(true);
        setActivityLabel('Reconnecting');
      }
    } finally {
      if (stateAbortRef.current === controller) stateAbortRef.current = null;
    }
  }, [activeSessionName, loadHistory]);

  // Reload the transcript now, even mid-turn: this phone missed live events (a reconnect that
  // could not resume, a partial replay, or events the server dropped), so its working steps are
  // stale. Answer text still streaming isn't saved yet; that reload waits for assistant_end.
  const resyncLive = useCallback(() => {
    const streamingText = messagesRef.current.some(message =>
      message.role === 'assistant' && message.streaming && message.text.trim().length > 0);
    if (busyRef.current && streamingText) {
      resyncPendingRef.current = true;
      return;
    }
    resyncPendingRef.current = false;
    void loadHistory(false);
  }, [loadHistory]);

  const handleEvent = useCallback((event: StreamEvent) => {
    if (!eventBelongsToSession(event, activeSessionName)) return;
    const kind = event.kind;

    if (kind === 'hello') {
      const busyNames = Array.isArray(event.busy) ? event.busy.map(String) : [];
      const busy = Boolean(activeSessionName && busyNames.includes(activeSessionName));
      busyRef.current = busy;
      setStreaming(busy);
      setWaitingForFirstToken(busy);
      // MUCLI_MOBILE_RECONNECT_YOLO_V1: reconnect history recovery. If
      // the phone missed turn_complete/history_refresh while suspended, a new
      // hello with this session no longer busy must reconcile from history.
      // A load that finished moments ago (opening the session) is already current.
      const loaded = historyLoadedRef.current;
      const fresh = !!loaded && loaded.sessionName === activeSessionName && Date.now() - loaded.at < HISTORY_FRESH_MS;
      if (event.resume === 'partial') resyncLive();
      else if (!busy && !fresh) void loadHistory(false);
      return;
    }

    // The server dropped events for this stream (it fell behind): reload.
    if (kind === 'resync') {
      resyncLive();
      return;
    }

    if (kind === 'interim_queued') {
      const item = event.item as InterimItem | undefined;
      if (item?.id) setQueued(current => (current.some(q => q.id === item.id) ? current : [...current, { id: item.id, text: typedText(String(item.text || '')) }]));
      return;
    }
    if (kind === 'interim_delivered') {
      const items = Array.isArray(event.items) ? event.items as InterimItem[] : [];
      // Delivered messages become ordinary user messages, shown as the user typed them.
      for (const item of items) {
        const shown = queuedRef.current.find(q => q.id === item.id);
        appendUserMessage(shown ? shown.text : String(item.text || ''), 'stream');
      }
      const ids = new Set(items.map(item => item.id));
      setQueued(current => current.filter(q => !ids.has(q.id)));
      return;
    }
    if (kind === 'interim_cancelled') {
      const id = String(event.id || '');
      setQueued(current => current.filter(q => q.id !== id));
      return;
    }

    if (kind === 'user_message') {
      const attachments = Array.isArray(event.attachments)
        ? event.attachments.filter(value => value && typeof value === 'object') as AttachmentDescriptor[]
        : [];
      appendUserMessage(String(event.text || ''), 'stream', attachments);
      return;
    }

    if (kind === 'assistant_start') {
      const turnId = String(event.turn_id || 'active-turn');
      setMessages(current => prepareForAssistantTurn(current, turnId));
      busyRef.current = true;
      setStreaming(true);
      setWaitingForFirstToken(true);
      setActivityLabel('Generating');
      return;
    }

    if (kind === 'assistant_delta') {
      busyRef.current = true;
      setStreaming(true);
      setWaitingForFirstToken(false);
      setActivityLabel('Generating');
      appendAssistantDelta(String(event.turn_id || 'active-turn'), String(event.text || ''));
      return;
    }

    if (kind === 'thinking_delta') {
      busyRef.current = true;
      setStreaming(true);
      setWaitingForFirstToken(true);
      setActivityLabel('Thinking');
      return;
    }

    if (kind === 'tool_call') {
      busyRef.current = true;
      setStreaming(true);
      setWaitingForFirstToken(true);
      const toolName = typeof event.tool_name === 'string' ? event.tool_name : '';
      setActivityLabel(toolName ? `Running ${toolName}` : 'Running tool');
      // Keep the generating label and also show the call as a ToolCard.
      // Buffered text lands first so the card sits after the words before it.
      flushPendingDeltas();
      const startedAt = Date.now();
      const toolId = `live-tool-${startedAt}-${liveToolSeqRef.current++}`;
      setMessages(current => layoutLive([...current, {
        id: toolId,
        role: 'tool',
        text: '',
        streaming: false,
        origin: 'stream',
        turnId: typeof event.turn_id === 'string' ? event.turn_id : undefined,
        tool: { id: toolId, name: toolName || 'tool', status: 'running', startedAt, live: true },
      }]));
      return;
    }

    if (kind === 'tool_result') {
      busyRef.current = true;
      setStreaming(true);
      setWaitingForFirstToken(true);
      const blocked = isPlanModeBlocked(event.text);
      if (blocked) {
        // A write tool was refused by the plan-mode hook: say so, and make
        // sure the indicator is showing.
        useConnectionStore.getState().setPlanMode(true);
        setActivityLabel('Blocked by plan mode');
      } else {
        setActivityLabel('Thinking');
      }
      // Settle the oldest running ToolCard with this result.
      const resultText = typeof event.text === 'string' ? event.text : '';
      setMessages(current => settleRunningTool(current, resultText, blocked));
      return;
    }

    if (kind === 'turn_receipt') {
      const receipt = event.receipt && typeof event.receipt === 'object' ? event.receipt as TurnReceipt : null;
      if (receipt) setReceipts(current => [...current.filter(r => r.turn == null || r.turn !== receipt.turn), receipt].slice(-MAX_TURN_RECEIPTS));
      return;
    }

    if (kind === 'plan_mode_changed') {
      useConnectionStore.getState().setPlanMode(Boolean(event.plan_mode));
      return;
    }

    if (kind === 'context_snapshot') {
      // Feeds the header context ring; replaces its periodic polling.
      const owner = typeof event.session_name === 'string' ? event.session_name : activeSessionName;
      useContextFillStore.getState().report(owner, event.fill_pct);
      return;
    }

    if (kind === 'command_started') {
      startCommand(String(event.text || ''));
      return;
    }

    if (kind === 'command_result') {
      const input = String(event.text || '');
      const run = commandRun(input, event.result);
      finishCommand(input || String((event.result as { command?: unknown } | undefined)?.command || '/command'), run);
      const data = (event.result && typeof event.result === 'object')
        ? (event.result as { data?: { plan_mode?: unknown } }).data
        : undefined;
      if (data && typeof data.plan_mode === 'boolean') {
        useConnectionStore.getState().setPlanMode(data.plan_mode);
      }
      return;
    }

    if (kind === 'subagent_start' || kind === 'subagent_progress' || kind === 'subagent_end') {
      upsertSubagent({
        ...event,
        status: kind === 'subagent_start'
          ? 'running'
          : (kind === 'subagent_end' ? String(event.status || 'done') : event.status),
      });
      return;
    }

    if (kind === 'subagent_snapshot') {
      replaceSubagentSnapshot(event);
      return;
    }

    if (kind === 'assistant_end') {
      // Round-44 F5: flush coalesced deltas BEFORE finalizing so the full
      // streamed text is in state when streaming is retired.
      flushPendingDeltas();
      finalizeAssistant(String(event.turn_id || 'active-turn'));
      // The answer just ended (messagesRef still shows it streaming until the next render), so
      // the reload resyncLive put off runs now.
      if (resyncPendingRef.current) {
        resyncPendingRef.current = false;
        void loadHistory(false);
      }
      if (busyRef.current) {
        setWaitingForFirstToken(true);
        setActivityLabel('Finishing');
        if (completionProbeRef.current) clearTimeout(completionProbeRef.current);
        completionProbeRef.current = setTimeout(() => {
          void syncSessionState();
        }, 500);
      }
      return;
    }

    if (kind === 'prompt') {
      busyRef.current = true;
      setStreaming(true);
      setWaitingForFirstToken(true);
      setActivityLabel('Waiting for approval');
      return;
    }

    if (kind === 'prompt_resolved' || kind === 'prompt_cancelled') {
      if (busyRef.current) {
        setWaitingForFirstToken(true);
        setActivityLabel('Generating');
      }
      return;
    }

    if (kind === 'turn_complete') {
      // Round-44 F5: never drop pending deltas on turn completion.
      flushPendingDeltas();
      if (handoffTimerRef.current) {
        clearTimeout(handoffTimerRef.current);
        handoffTimerRef.current = null;
      }
      if (completionProbeRef.current) {
        clearTimeout(completionProbeRef.current);
        completionProbeRef.current = null;
      }
      busyRef.current = false;
      setStreaming(false);
      setWaitingForFirstToken(false);
      setActivityLabel('Thinking');
      // Round-31 F35: the turn_complete publish carries the post-turn
      // revision (chat.py _drive); capture it as the fresh If-Match token
      // so the next offline mutation CASes against the state just written.
      // Round-32b F4: lossless token capture (never Number()-convert).
      const completedRevision = revisionToken(event.revision);
      if (completedRevision !== null) {
        useConnectionStore.getState().setSessionRevision(completedRevision);
      }
      const result = event.result && typeof event.result === 'object'
        ? event.result as Record<string, unknown>
        : null;
      if (result?.status === 'error' && result.error) {
        setError(String(result.error));
      }
      const turnStats = result?.turn_stats && typeof result.turn_stats === 'object'
        ? result.turn_stats as TurnStats
        : undefined;
      setMessages(current => {
        let lastUser = -1;
        for (let i = current.length - 1; i >= 0; i -= 1) {
          if (current[i].role === 'user') { lastUser = i; break; }
        }
        const retired = current.map((message, i) =>
          i === lastUser && turnStats ? { ...message, stats: turnStats } :
          message.role === 'assistant' && message.streaming
            ? { ...message, streaming: false, handoff: undefined }
            : { ...message, handoff: undefined }
        );
        return groupIntermediateTurns(retired, current);
      });
      setArtifactRevision(value => value + 1);
      // Do NOT call loadHistory here. The server may not have persisted
      // the final assistant message yet, so loadHistory would replace
      // the live-streamed message with stale history (missing the last
      // turn) — causing the screen to flash and the final output to
      // vanish. Instead, wait for the `history_refresh` SSE event,
      // which the server emits after the session is safely persisted.
      // Safety net: if history_refresh doesn't arrive in 3s, force reload.
      if (historyFallbackRef.current) clearTimeout(historyFallbackRef.current);
      historyFallbackRef.current = setTimeout(() => {
        historyFallbackRef.current = null;
        void loadHistory(false);
      }, 3000);
      return;
    }

    if (kind === 'artifact_created') {
      const artifact = asInlineArtifact(event.artifact);
      if (artifact) {
        setMessages(current => {
          const updated = [...current];
          const existing = updated.findIndex(message =>
            message.role === 'visualization'
            && message.artifact?.artifact_id === artifact.artifact_id,
          );
          const next: ChatMessage = {
            id: `visualization-${artifact.artifact_id}`,
            role: 'visualization',
            text: '',
            streaming: false,
            origin: 'stream',
            artifact,
          };
          if (existing >= 0) {
            updated[existing] = next;
            return updated;
          }

          // MUCLI_VISUALIZATION_TIMELINE_V2: close the current assistant segment
          // at the artifact boundary. Future deltas create a new segment after
          // the visualization instead of mutating text above it.
          let insertAt = updated.length;
          for (let index = updated.length - 1; index >= 0; index -= 1) {
            const message = updated[index];
            if (message.role === 'assistant' && message.streaming) {
              if (message.turnId) seenAssistantTurnsRef.current.delete(message.turnId);
              updated[index] = {
                ...message,
                id: `${message.id}-segment-${artifact.artifact_id}`,
                turnId: `${message.turnId || 'active-turn'}-segment-${artifact.artifact_id}`,
                streaming: false,
              };
              insertAt = index + 1;
              break;
            }
          }
          updated.splice(insertAt, 0, next);
          return updated;
        });
      }
      setArtifactRevision(value => value + 1);
      return;
    }

    if (kind === 'history_refresh') {
      if (historyFallbackRef.current) {
        clearTimeout(historyFallbackRef.current);
        historyFallbackRef.current = null;
      }
      setArtifactRevision(value => value + 1);
      if (!busyRef.current) void loadHistory(false);
      return;
    }

    if (kind === 'session_updated') {
      // Round-31 F35: the watcher now publishes the post-reload session
      // revision in session_updated; capture it as the If-Match token so
      // offline mutations CAS against the server state we just learned
      // about. Round-32b F4: lossless token capture — the decimal string
      // form (revision above 2^53-1) must pass through verbatim.
      // Round-33b F3: a session_updated WITHOUT a valid revision is the
      // deferred/failed-reload path (round-32 F7) — the server state this
      // event describes was NOT re-read, so any previously captured token
      // is now known-stale. Reset it to null: the next offline send then
      // goes out UNGUARDED (server decides) rather than 409-ing forever
      // against a dead token. The successful deferred_reload event DOES
      // carry a fresh revision and re-arms the guard here.
      const updatedRevision = revisionToken(event.revision);
      useConnectionStore.getState().setSessionRevision(updatedRevision);
      if (!busyRef.current) void loadHistory(false);
      return;
    }

    if (kind === 'error') {
      if (completionProbeRef.current) {
        clearTimeout(completionProbeRef.current);
        completionProbeRef.current = null;
      }
      busyRef.current = false;
      setStreaming(false);
      setWaitingForFirstToken(false);
      setMessages(current => current.map(message =>
        message.role === 'assistant' && message.streaming
          ? { ...message, streaming: false }
          : message
      ));
      setError(String(event.text || 'Agent error'));
      // Same as turn_complete: skip loadHistory when SSE connected.
      // The server will emit history_refresh after persisting.
      if (!sseConnectedRef.current) void loadHistory(false);
    }
  }, [
    activeSessionName,
    resyncLive,
    appendAssistantDelta,
    appendUserMessage,
    finalizeAssistant,
    flushPendingDeltas,
    loadHistory,
    replaceSubagentSnapshot,
    syncSessionState,
    upsertSubagent,
  ]);

  useEffect(() => {
    subscriptionRef.current?.close();
    subscriptionRef.current = null;
    historyAbortRef.current?.abort();
    historyAbortRef.current = null;
    olderHistoryAbortRef.current?.abort();
    olderHistoryAbortRef.current = null;
    historyRequestRef.current = null;
    stateAbortRef.current?.abort();
    stateAbortRef.current = null;
    const sessionChanged = lastSessionRef.current !== activeSessionName;
    lastSessionRef.current = activeSessionName;
    if (sessionChanged) {
      // A session opened before shows its last transcript at once; the load below reconciles it.
      const cached = activeSessionName ? transcriptsFor().get(activeSessionName) : undefined;
      // The refs follow at once, so nothing read before the next render belongs to the old session.
      messagesRef.current = cached ? cached.messages : [];
      hasMoreRef.current = cached ? cached.hasMore : false;
      setMessages(messagesRef.current);
      setHistoryCached(!!cached);
      if (cached) setHistoryLoading(false);
      setError(null);
      setActivityLabel('Thinking');
      busyRef.current = false;
      historyHydratedRef.current = cached ? activeSessionName : null;
      historyLoadedRef.current = null;
      externalWriteAtRef.current = 0;
      oldestLoadedIndexRef.current = cached ? cached.oldestIndex : null;
      loadingOlderRef.current = false;
      setHasMore(cached ? cached.hasMore : false);
      setLoadingOlder(false);
      setArtifactRevision(value => value + 1);
      seenAssistantTurnsRef.current.clear();
      if (completionProbeRef.current) {
        clearTimeout(completionProbeRef.current);
        completionProbeRef.current = null;
      }
      if (handoffTimerRef.current) {
        clearTimeout(handoffTimerRef.current);
        handoffTimerRef.current = null;
      }
      if (historyFallbackRef.current) {
        clearTimeout(historyFallbackRef.current);
        historyFallbackRef.current = null;
      }
    }
    setSseConnected(false);

    if (!activeSessionName) {
      setHistoryLoading(false);
      setStreaming(false);
      setWaitingForFirstToken(false);
      return undefined;
    }

    streamOpenedRef.current = false;
    resyncPendingRef.current = false;
    void loadHistory(false);
    subscriptionRef.current = subscribeToEvents({
      onOpen: info => {
        setSseConnected(true);
        void syncSessionState();
        // A reopened stream that could not resume from its last event missed what happened
        // meanwhile: reload the running turn now instead of when it ends.
        if (streamOpenedRef.current && !info?.resumed) resyncLive();
        streamOpenedRef.current = true;
      },
      onMessage: handleEvent,
      onError: () => {
        setSseConnected(false);
        if (busyRef.current) {
          setStreaming(true);
          setWaitingForFirstToken(true);
          setActivityLabel('Reconnecting');
        }
        void syncSessionState();
      },
      onClose: () => {
        setSseConnected(false);
        void syncSessionState();
      },
    }, { sessionName: activeSessionName });

    void syncSessionState();
    const poll = setInterval(() => {
      // A connected event stream already carries busy, completion, prompt,
      // artifact, and external session updates. Skip only while connected AND
      // busy so idle sessions still reconcile; this keeps mobile from
      // hammering the host while an agent runs.
      // A poll fires before the 8s request deadline. Let a slow response finish.
      if (stateAbortRef.current || (sseConnectedRef.current && busyRef.current)) return;
      // Nothing to reconcile while the app is not in front; the stream's reconnect does it on return.
      if (AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
      void syncSessionState();
    }, SESSION_POLL_MS);

    return () => {
      clearInterval(poll);
      // Keep what was on screen for the next visit, once it is the session's real history.
      if (activeSessionName && historyHydratedRef.current === activeSessionName) {
        rememberTranscript(activeSessionName, messagesRef.current, hasMoreRef.current, oldestLoadedIndexRef.current);
      }
      if (completionProbeRef.current) {
        clearTimeout(completionProbeRef.current);
        completionProbeRef.current = null;
      }
      if (historyFallbackRef.current) {
        clearTimeout(historyFallbackRef.current);
        historyFallbackRef.current = null;
      }
      if (handoffTimerRef.current) {
        clearTimeout(handoffTimerRef.current);
        handoffTimerRef.current = null;
      }
      subscriptionRef.current?.close();
      subscriptionRef.current = null;
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
      olderHistoryAbortRef.current?.abort();
      olderHistoryAbortRef.current = null;
      stateAbortRef.current?.abort();
      stateAbortRef.current = null;
    };
  }, [activeSessionName, handleEvent, loadHistory, reconnectKey, resyncLive, syncSessionState]);

  const sendMessage = useCallback(async (text: string, attachments: AttachmentDescriptor[] = []) => {
    let trimmed = text.trim();
    if (!trimmed && attachments.length > 0) trimmed = 'Please review the attached document(s).';
    if (!trimmed || !activeSessionName) return false;
    if (trimmed.startsWith('/') && attachments.length === 0) {
      // A command: shown as a command row, never as a chat turn — no thinking or
      // working state, and it may run alongside an agent turn.
      setError(null);
      startCommand(trimmed);
      try {
        await chatApi.send(trimmed, activeSessionName);
        void refreshPlanMode(activeSessionName);
      } catch (commandError) {
        finishCommand(trimmed, { input: trimmed, running: false, ok: false, message: String(commandError), output: '' });
      }
      return true;
    }
    if (busyRef.current) {
      if (attachments.length > 0) {
        setError("Attachments can't join a running turn. Send them when the turn ends.");
        return false;
      }
      try {
        const response = await chatApi.send(trimmed, activeSessionName);
        if (response.queued && response.interim) {
          const item = response.interim;
          setQueued(current => (current.some(q => q.id === item.id) ? current : [...current, { id: item.id, text: typedText(item.text) }]));
        } else if (response.accepted) {
          appendUserMessage(trimmed, 'local');
        }
        return true;
      } catch (sendError) {
        setError(String(sendError));
        return false;
      }
    }

    setError(null);
    busyRef.current = true;
    setStreaming(true);
    setWaitingForFirstToken(true);
    setActivityLabel(sseConnectedRef.current ? 'Thinking' : 'Connecting');
    appendUserMessage(trimmed, 'local', attachments);

    // G5 (§3.6): offline sends join the outbound queue and replay on the
    // next reconnect; the optimistic user bubble above keeps the chat UX.
    // F11: carry the last-known session revision as If-Match so a stale
    // send is rejected (409) instead of silently clobbering.
    if (await queueIfOffline('chat_send', {
      text: trimmed,
      session_name: activeSessionName,
      attachment_ids: attachments.map(item => item.attachment_id),
    }, {
      sessionName: activeSessionName,
      ifMatch: useConnectionStore.getState().sessionRevision ?? undefined,
    })) {
      busyRef.current = false;
      setStreaming(false);
      setWaitingForFirstToken(false);
      setActivityLabel('Queued (offline)');
      return true;
    }

    try {
      const response = await chatApi.send(trimmed, activeSessionName, attachments.map(item => item.attachment_id));
      // Round-32b F5: capture the send response's revision — covers the
      // SSE-missed-terminal-event case (the phone never saw turn_complete,
      // so this response is the only fresh If-Match source). Same lossless
      // token handling as F4; only valid tokens update the store.
      const sendRevision = revisionToken(response.revision);
      if (sendRevision !== null) {
        useConnectionStore.getState().setSessionRevision(sendRevision);
      }
      return true;
    } catch (sendError) {
      setError(String(sendError));
      // Round-19 F42: the send never reached/failed at the server — the
      // turn is NOT in flight. Clear the local busy state BEFORE the
      // reconciliation attempt; if syncSessionState also fails it
      // deliberately preserves a busy presentation, which dead-locked
      // the send guard (busyRef stays true forever, no further sends).
      busyRef.current = false;
      setStreaming(false);
      setWaitingForFirstToken(false);
      setActivityLabel('Send failed');
      try {
        await syncSessionState();
      } catch {
        // Reconciliation failed — the local state above is still the
        // truthful one (nothing is running server-side).
      }
      return false;
    }
  }, [activeSessionName, appendUserMessage, finishCommand, startCommand, syncSessionState]);

  const stop = useCallback(async () => {
    if (!activeSessionName) return;
    setActivityLabel('Stopping');
    try {
      await chatApi.interrupt(activeSessionName);
    } catch (stopError) {
      setError(String(stopError));
    }
    await syncSessionState();
  }, [activeSessionName, syncSessionState]);

  const retry = useCallback(() => {
    setError(null);
    setReconnectKey(value => value + 1);
    void loadHistory(false);
    void syncSessionState();
  }, [loadHistory, syncSessionState]);

  // Receipts belong to the session they arrived for.
  useEffect(() => { setReceipts([]); }, [activeSessionName]);
  // Waiting messages belong to their session; refetch them when the session changes.
  useEffect(() => {
    setQueued([]);
    if (!activeSessionName) return;
    chatApi.listInterim(activeSessionName)
      .then(res => setQueued((res.items || []).map(item => ({ id: item.id, text: typedText(item.text) }))))
      .catch(() => undefined);
  }, [activeSessionName]);

  const cancelQueued = useCallback(async (id: string) => {
    if (!activeSessionName) return;
    try {
      await chatApi.cancelInterim(id, activeSessionName);
    } catch {
      // 404: already delivered; the interim_delivered event moves it into the transcript.
    }
    setQueued(current => current.filter(q => q.id !== id));
  }, [activeSessionName]);

  return {
    messages,
    setMessages,
    receipts,
    streaming,
    waitingForFirstToken,
    historyLoading,
    historyCached,
    historyProgress,
    activityLabel,
    sseConnected,
    error,
    artifactRevision,
    hasMore,
    loadingOlder,
    queued,
    cancelQueued,
    sendMessage,
    stop,
    retry,
    loadOlderHistory,
  };
}
