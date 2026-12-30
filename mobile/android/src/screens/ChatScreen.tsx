// The conversation (mobile_parity.md §6 Chat; web .w-transcript).
//
// Data and session behaviour (history window, streaming, offline queue, If-Match, eviction) stay
// in useChatSession; this screen renders them. Assistant prose sits on the page without a bubble;
// user turns are accent-wash bubbles. A finished turn folds into "Worked for 12s · 5 steps", and
// its tool calls fold into the web's summary line ("Read 3 files · ran 2 commands"), from the
// shared tool-list model. Approvals and questions sit inline at the end of the transcript (n of m)
// and leave a resolved breadcrumb; when the card is scrolled away a "needs you" pill brings it
// back. The composer foot carries mode, model, effort, plan, auto-approve and the context ring.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, FlatList, KeyboardAvoidingView, Platform, StyleSheet, View } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import * as Clipboard from 'expo-clipboard';
import { audioApi } from '../api/audio';
import type { AttachmentDescriptor } from '../api/attachments';
import { useChatSession, type ChatMessage } from '../hooks/useChatSession';
import { useCommandCompletion, type CompletionItem } from '../hooks/useCommandCompletion';
import { useMotionPreference } from '../hooks/useMotionPreference';
import { useConnectionStore } from '../store/connection';
import { useActivePrompt, usePromptStore, type ResolvedEntry } from '../store/prompts';
import { mergeDraft, useComposerDraft } from '../store/composerDraft';
import { useTheme } from '../theme/ThemeContext';
import { easings, motion, radii, spacing } from '../theme/tokens';
import { ArtifactStrip } from '../components/ArtifactStrip';
import { AttachmentSheet } from '../components/AttachmentSheet';
import { ConversationStageRail, conversationStages } from '../components/ConversationStageRail';
import { EffortControl } from '../components/EffortControl';
import { GeneratingIndicator } from '../components/GeneratingIndicator';
import { usePlanMode } from '../components/PlanModeIndicator';
import { SubagentActivityPanel } from '../components/SubagentActivityPanel';
import { inlineMediaKind } from '../api/artifacts';
import { MediaCard } from '../components/MediaCard';
import { VisualizationCard } from '../components/VisualizationCard';
import { NeedsYouBanner } from '../components/PromptHost';
import { LoopMissionStrip } from '../components/chat/LoopMissionStrip';
import { navigateTo } from '../navigation/nav';
import { InlinePrompt, ResolvedLine } from '../components/chat/InlinePrompt';
import { useAutoApprove } from '../components/chat/useAutoApprove';
import { TurnReceiptRow } from '../components/modes/TurnReceipt';
import { placeReceipts } from '../components/modes/modeModel';
import type { TurnReceipt } from '../api/modeState';
import { useContextFill } from '../components/chat/useContextFill';
import { Composer } from '../ui/Composer';
import { ToolList } from '../ui/ToolList';
import { cardFromCall, groupCards, type ToolListItem } from '../ui/toolList';
import { Button, IconButton } from '../ui/Button';
import { Chip } from '../ui/Chip';
import { EmptyState, ErrorState } from '../ui/Feedback';
import { Icon } from '../ui/Icon';
import { Markdown } from '../ui/Markdown';
import { LoadingRing } from '../ui/LoadingRing';
import { StatusSheen } from '../ui/StatusSheen';
import { Pressable } from '../ui/Pressable';
import { Text } from '../ui/Text';
import { ToolCard } from '../ui/ToolCard';
import { Pre } from '../ui/Card';
import { useGlass } from '../ui/Glass';
import { formatSeconds, formatTokenCount, formatUsd } from '../ui/turnStats';
import { NoteMentions } from '../components/NoteMentions';

export type ChatScreenProps = {
  mode: { name: string; label: string };
  onOpenModes: () => void;
  onOpenSettings: () => void;
  onOpenContext: () => void;
  artifactsVisible: boolean;
};

/** A collapse's children as rows: prose, and each run of tool calls as one tool list. */
export function interimRows(children: ChatMessage[]): Array<{ key: string; message?: ChatMessage; tools?: ToolListItem[] }> {
  const out: Array<{ key: string; message?: ChatMessage; tools?: ToolListItem[] }> = [];
  let run: ChatMessage[] = [];
  const flush = () => {
    if (run.length) out.push({ key: `tools-${run[0].id}`, tools: groupCards(run.map(m => cardFromCall(m.tool!))) });
    run = [];
  };
  for (const child of children) {
    if (child.role === 'tool' && child.tool) { run.push(child); continue; }
    flush();
    if (child.role === 'assistant') out.push({ key: child.id, message: child });
  }
  flush();
  return out;
}

export function ChatScreen({ mode, onOpenModes, onOpenSettings, onOpenContext, artifactsVisible }: ChatScreenProps) {
  const { colors } = useTheme();
  const glass = useGlass();
  const focused = useIsFocused();
  const activeSessionName = useConnectionStore(s => s.activeSessionName);
  const activeProvider = useConnectionStore(s => s.activeProvider);
  const activeModel = useConnectionStore(s => s.activeModel);
  const isConnected = useConnectionStore(s => s.isConnected);
  const {
    messages, setMessages, receipts, streaming, waitingForFirstToken, historyLoading, historyCached, historyProgress, activityLabel, sseConnected, error,
    artifactRevision, hasMore, loadingOlder, sendMessage, stop, retry, loadOlderHistory, queued, cancelQueued,
  } = useChatSession(activeSessionName);
  // Default-mode turn receipts, each under the last assistant message of its turn.
  const receiptsById = useMemo(() => placeReceipts(messages, receipts || []), [messages, receipts]);
  const plan = usePlanMode();
  const auto = useAutoApprove();
  const fill = useContextFill(activeSessionName, isConnected);
  const { prompt, index: promptIndex, total: promptTotal } = useActivePrompt();
  const submitting = usePromptStore(s => s.submitting);
  const promptError = usePromptStore(s => s.error);
  const answer = usePromptStore(s => s.answer);
  const cancel = usePromptStore(s => s.cancel);
  const setPromptIndex = usePromptStore(s => s.setIndex);
  const resolvedAll = usePromptStore(s => s.resolved[activeSessionName || '']);
  const setChatVisible = usePromptStore(s => s.setChatVisible);
  const setLastMessageId = usePromptStore(s => s.setLastMessageId);

  const [input, setInput] = useState('');
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [selectedAttachments, setSelectedAttachments] = useState<AttachmentDescriptor[]>([]);
  const [activeMessageIndex, setActiveMessageIndex] = useState(0);
  const [atEnd, setAtEnd] = useState(true);

  const flatListRef = useRef<FlatList<ChatMessage>>(null);
  // Entering a session: the transcript stays hidden behind a loading ring until history is in
  // and the list has stopped growing, then appears once, already at its last message.
  const [settled, setSettled] = useState(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settledRef = useRef(false);
  settledRef.current = settled;
  // A transcript restored from memory only needs its rows laid out, not a download.
  const settleDelay = historyCached ? 60 : 250;
  const settleDelayRef = useRef(settleDelay);
  settleDelayRef.current = settleDelay;
  const settleSoon = useCallback((delay: number) => {
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      flatListRef.current?.scrollToEnd({ animated: false });
      requestAnimationFrame(() => setSettled(true));
    }, delay);
  }, []);
  const loadingOlderRef = useRef(false);
  const checkpointRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCheckpointIndexRef = useRef<number | null>(null);
  const checkpointJumpAttemptsRef = useRef(0);
  const olderCheckpointAnchorRef = useRef<string | null | undefined>(undefined);
  // Following the bottom is the user's choice: a drag or fling stops it, and only coming to
  // rest at the bottom resumes it. Scroll events never re-enable it mid-gesture, so content
  // growing while a finger is down can't pull the list back.
  const followOutputRef = useRef(true);
  const gestureRef = useRef(false);
  const atEndRef = useRef(true);
  const contentHeightRef = useRef(0);
  const scrollThrottleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const visualizationActiveRef = useRef(false);
  const completion = useCommandCompletion();

  // The inline card is the surface while the transcript is on screen.
  useEffect(() => {
    setChatVisible(focused);
    return () => setChatVisible(false);
  }, [focused, setChatVisible]);
  useEffect(() => { setLastMessageId(messages.length ? messages[messages.length - 1].id : null); }, [messages, setLastMessageId]);
  // Text handed over by another screen (Workspace → Ask in chat) lands in the composer.
  const pendingDraft = useComposerDraft(s => s.draft);
  const takeDraft = useComposerDraft(s => s.take);
  useEffect(() => {
    if (!focused || pendingDraft === null) return;
    const draft = takeDraft();
    if (draft) setInput(current => mergeDraft(current, draft));
  }, [focused, pendingDraft, takeDraft]);

  // Resolved prompts (approvals, answers) are part of the work: each joins the activity row of
  // the exchange it was answered in, so they never pile up under the latest answer.
  const { resolvedAfter, resolvedTrailing } = useMemo(() => {
    const rowOf = new Map<string, string>();
    let exchange: string[] = [];
    let row: string | null = null;
    let lastRow: string | null = null;
    const close = () => { if (row) for (const id of exchange) rowOf.set(id, row); exchange = []; row = null; };
    for (const m of messages) {
      if (m.role === 'user') close();
      exchange.push(m.id);
      if (m.role === 'collapse') {
        row = lastRow = m.id;
        for (const child of m.childTurns || []) exchange.push(child.id);
      }
    }
    close();
    const known = new Set(messages.flatMap(m => [m.id, ...(m.childTurns || []).map(c => c.id)]));
    const after: Record<string, ResolvedEntry[]> = {};
    const trailing: ResolvedEntry[] = [];
    for (const entry of resolvedAll || []) {
      // An anchor that no longer exists (ids replaced by a history reload) joins the newest row.
      const target = entry.after && known.has(entry.after) ? rowOf.get(entry.after) : lastRow;
      if (target) (after[target] ||= []).push(entry);
      else trailing.push(entry);
    }
    return { resolvedAfter: after, resolvedTrailing: trailing };
  }, [messages, resolvedAll]);

  const viewabilityRef = useRef(({ viewableItems }: { viewableItems: Array<{ index: number | null }> }) => {
    const indexes = viewableItems.map(item => item.index).filter((i): i is number => i !== null).sort((a, b) => a - b);
    if (!indexes.length) return;
    const pending = pendingCheckpointIndexRef.current;
    if (pending !== null && indexes.includes(pending)) {
      setActiveMessageIndex(pending);
      pendingCheckpointIndexRef.current = null;
      checkpointJumpAttemptsRef.current = 0;
      if (checkpointRetryTimerRef.current) clearTimeout(checkpointRetryTimerRef.current);
      checkpointRetryTimerRef.current = null;
    } else {
      setActiveMessageIndex(indexes[0]);
    }
  });
  // FlatList requires a stable viewabilityConfig identity.
  const viewabilityConfigRef = useRef({ itemVisiblePercentThreshold: 20 });

  // A jump moves the list at most twice: when the target row isn't laid out yet, one estimated
  // scroll brings it into the render window, then one exact jump lands on it once measured.
  // The old fixed-interval retry loop moved the list up to a dozen times per tap.
  const jumpToCheckpoint = useCallback((messageIndex: number) => {
    // A new tap replaces any jump still in progress.
    if (checkpointRetryTimerRef.current) clearTimeout(checkpointRetryTimerRef.current);
    checkpointRetryTimerRef.current = null;
    followOutputRef.current = false;
    pendingCheckpointIndexRef.current = messageIndex;
    checkpointJumpAttemptsRef.current = 0;
    setActiveMessageIndex(messageIndex);
    flatListRef.current?.scrollToIndex({ index: messageIndex, animated: false, viewPosition: 0 });
  }, []);

  const onCheckpointScrollFailed = useCallback(({ index, averageItemLength }: { index: number; averageItemLength: number }) => {
    if (pendingCheckpointIndexRef.current !== index) return;
    checkpointJumpAttemptsRef.current += 1;
    if (checkpointJumpAttemptsRef.current > 1) {
      // The exact jump still couldn't land: stay where the estimate put us.
      pendingCheckpointIndexRef.current = null;
      return;
    }
    flatListRef.current?.scrollToOffset({ offset: Math.max(0, index * Math.max(1, averageItemLength)), animated: false });
    if (checkpointRetryTimerRef.current) clearTimeout(checkpointRetryTimerRef.current);
    // Give the list time to render and measure rows around the estimate before the exact jump.
    checkpointRetryTimerRef.current = setTimeout(() => {
      checkpointRetryTimerRef.current = null;
      if (pendingCheckpointIndexRef.current !== index) return;
      flatListRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0 });
    }, 250);
  }, []);

  const loadOlderCheckpoints = useCallback(() => {
    if (loadingOlder) return;
    const stages = conversationStages(messages);
    olderCheckpointAnchorRef.current = stages[0]?.key ?? null;
    void loadOlderHistory().then(count => { if (count <= 0) olderCheckpointAnchorRef.current = undefined; });
  }, [loadOlderHistory, loadingOlder, messages]);

  useEffect(() => {
    const anchorKey = olderCheckpointAnchorRef.current;
    if (anchorKey === undefined) return;
    const stages = conversationStages(messages);
    const anchorIndex = anchorKey === null ? stages.length : stages.findIndex(stage => stage.key === anchorKey);
    if (anchorIndex <= 0) return;
    olderCheckpointAnchorRef.current = undefined;
    jumpToCheckpoint(stages[anchorIndex - 1].messageIndex);
  }, [jumpToCheckpoint, messages]);

  useEffect(() => () => {
    if (checkpointRetryTimerRef.current) clearTimeout(checkpointRetryTimerRef.current);
    if (scrollThrottleRef.current) clearTimeout(scrollThrottleRef.current);
  }, []);

  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  // Streaming grows the list many times per second: follow it, throttled.
  const scrollToBottom = useCallback((_width?: number, height?: number) => {
    // Only growth is followed: a row collapsing or being re-measured never moves the list.
    const grew = typeof height !== 'number' || height > contentHeightRef.current;
    if (typeof height === 'number') contentHeightRef.current = height;
    if (!settledRef.current) {
      flatListRef.current?.scrollToEnd({ animated: false });
      if (settleTimerRef.current) settleSoon(settleDelayRef.current);
      return;
    }
    if (!grew || gestureRef.current) return;
    if (!streamingRef.current || !followOutputRef.current || visualizationActiveRef.current) return;
    if (scrollThrottleRef.current) return;
    scrollThrottleRef.current = setTimeout(() => {
      scrollThrottleRef.current = null;
      if (streamingRef.current && followOutputRef.current && !gestureRef.current && !visualizationActiveRef.current) {
        flatListRef.current?.scrollToEnd({ animated: false });
      }
    }, 48);
  }, [settleSoon]);

  const goToEnd = useCallback(() => {
    followOutputRef.current = true;
    atEndRef.current = true;
    setAtEnd(true);
    flatListRef.current?.scrollToEnd({ animated: true });
  }, []);

  useEffect(() => {
    pendingCheckpointIndexRef.current = null;
    checkpointJumpAttemptsRef.current = 0;
    olderCheckpointAnchorRef.current = undefined;
    if (checkpointRetryTimerRef.current) clearTimeout(checkpointRetryTimerRef.current);
    checkpointRetryTimerRef.current = null;
    followOutputRef.current = true;
    setSettled(false);
  }, [activeSessionName]);

  // Once history is in, give the list a moment to lay out; an empty session settles at once.
  // The fallback keeps a list that never reports its size from hiding the conversation.
  useEffect(() => {
    if (settled || historyLoading) return undefined;
    settleSoon(messages.length ? settleDelay : 0);
    const fallback = setTimeout(() => setSettled(true), 2500);
    return () => clearTimeout(fallback);
  }, [historyLoading, messages.length, settleDelay, settleSoon, settled]);

  useEffect(() => () => { if (settleTimerRef.current) clearTimeout(settleTimerRef.current); }, []);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text && selectedAttachments.length === 0) return;
    // While the model works, text is sent as an interim message: it joins the turn at its next step.
    followOutputRef.current = true;
    const sent = await sendMessage(text, selectedAttachments);
    if (!sent) return;
    setInput('');
    setSelectedAttachments([]);
    completion.close();
    requestAnimationFrame(() => flatListRef.current?.scrollToEnd({ animated: false }));
  }, [completion, input, selectedAttachments, sendMessage, streaming]);

  const onInputChange = useCallback((text: string) => {
    setInput(text);
    if (text.startsWith('/') && !text.includes('\n')) completion.update(text);
    else if (completion.visible) completion.close();
  }, [completion]);

  const onAcceptCompletion = useCallback((item: CompletionItem) => {
    const next = `${item.value} `;
    setInput(next);
    if (item.level === 0) completion.update(next);
    else completion.close();
  }, [completion]);

  const onVisualizationInteractionChange = useCallback((active: boolean) => {
    visualizationActiveRef.current = active;
    if (active) followOutputRef.current = false;
  }, []);

  const transcribe = useCallback(async (uri: string) => (await audioApi.stt(uri, activeSessionName || undefined)).text, [activeSessionName]);

  // While a turn runs, its newest text is a progress note, not the answer.
  const liveStatusId = useMemo(() => {
    if (!streaming) return null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role === 'user') return null;
      if (m.role === 'assistant' && m.text.trim()) return m.id;
    }
    return null;
  }, [messages, streaming]);

  const toggleCollapse = useCallback((id: string) => {
    setMessages(current => current.map(m => (m.id === id ? { ...m, collapseOpen: !m.collapseOpen } : m)));
  }, [setMessages]);

  const renderMessage = useCallback(({ item }: { item: ChatMessage }) => (
    <MessageRow item={item} crumbs={resolvedAfter[item.id]} receipt={receiptsById[item.id]} live={item.id === liveStatusId}
      sessionName={activeSessionName} onToggle={toggleCollapse} onVisualizationInteractionChange={onVisualizationInteractionChange} />
  ), [activeSessionName, liveStatusId, onVisualizationInteractionChange, receiptsById, resolvedAfter, toggleCollapse]);

  const onScroll = useCallback((event: any) => {
    const native = event?.nativeEvent;
    if (!native) return;
    const distanceFromEnd = Math.max(0, native.contentSize.height - native.layoutMeasurement.height - native.contentOffset.y);
    if (!settledRef.current) return;
    if (native.contentOffset.y < 100 && hasMore && !loadingOlder && !loadingOlderRef.current) {
      loadingOlderRef.current = true;
      void loadOlderHistory().finally(() => { loadingOlderRef.current = false; });
    }
    // Hysteresis: "at the end" starts within 24px and ends past 100px, so hovering near the
    // edge doesn't flip it (and re-render the screen) on every event.
    const end = atEndRef.current ? distanceFromEnd <= 100 : distanceFromEnd <= 24;
    if (end !== atEndRef.current) {
      atEndRef.current = end;
      setAtEnd(end);
    }
    // Leaving the end always stops following; arriving re-enables it only once no gesture is
    // moving the list (see onScrollEnd).
    if (!end) followOutputRef.current = false;
    else if (!gestureRef.current && !visualizationActiveRef.current) followOutputRef.current = true;
  }, [hasMore, loadOlderHistory, loadingOlder]);

  const onScrollBegin = useCallback(() => {
    gestureRef.current = true;
    followOutputRef.current = false;
  }, []);
  // A drag ends either at rest or with a fling (momentum begins); only the final stop decides.
  const onScrollEnd = useCallback((event: any) => {
    const native = event?.nativeEvent;
    gestureRef.current = false;
    if (!native) return;
    const distanceFromEnd = Math.max(0, native.contentSize.height - native.layoutMeasurement.height - native.contentOffset.y);
    const end = distanceFromEnd <= 24;
    atEndRef.current = end;
    setAtEnd(end);
    if (!visualizationActiveRef.current) followOutputRef.current = end;
  }, []);

  const hint = prompt ? (
    <View style={styles.hintRow}>
      <Text variant="caption" style={{ color: colors.attention.ink }}>◆ Waiting for your answer above</Text>
      <Button variant="ghost" label="Review" onPress={goToEnd} testID="composer-review" />
    </View>
  ) : streaming ? (
    <Text variant="caption" tone="ink3">{sseConnected ? 'Working · ■ to stop' : 'Reconnecting…'}</Text>
  ) : null;

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.timeline}>
        <FlatList
          style={settled ? null : styles.hidden}
          testID="chat-transcript"
          ref={flatListRef}
          data={messages}
          keyExtractor={item => item.id}
          renderItem={renderMessage}
          initialNumToRender={20}
          maxToRenderPerBatch={10}
          updateCellsBatchingPeriod={32}
          windowSize={9}
          removeClippedSubviews={false}
          contentContainerStyle={[styles.list, messages.length === 0 && !prompt ? styles.listEmpty : null]}
          // Hold the visible rows in place whenever the reader is away from the end, so older
          // messages prepended above don't move the view. Keyed to position, not to the load
          // flag: the older rows and loadingOlder=false land in the same render, so a flag-keyed
          // anchor was already off when the rows arrived, the list stayed at the top, and the
          // next scroll event loaded again (endless jumping). At the end it stays off, so it
          // never fights following new output.
          maintainVisibleContentPosition={atEnd ? undefined : { minIndexForVisible: 0 }}
          keyboardShouldPersistTaps="always"
          keyboardDismissMode="none"
          onScroll={onScroll}
          onViewableItemsChanged={viewabilityRef.current}
          viewabilityConfig={viewabilityConfigRef.current}
          onScrollToIndexFailed={onCheckpointScrollFailed}
          scrollEventThrottle={32}
          onScrollBeginDrag={onScrollBegin}
          onScrollEndDrag={event => {
            // A fling continues as momentum; its end is reported by onMomentumScrollEnd.
            const velocity = event?.nativeEvent?.velocity?.y ?? 0;
            if (Math.abs(velocity) < 0.05) onScrollEnd(event);
          }}
          onMomentumScrollBegin={() => { gestureRef.current = true; }}
          onMomentumScrollEnd={onScrollEnd}
          onContentSizeChange={scrollToBottom}
          onLayout={() => scrollToBottom()}
          ListHeaderComponent={
            <View>
              {loadingOlder ? <View style={styles.loadingOlder}><GeneratingIndicator label="Loading older messages" /></View> : null}
              {error && messages.length > 0 ? (
                <View accessibilityRole="alert" style={[styles.inlineError, { backgroundColor: glass.tint('danger'), borderColor: glass.edge }]}>
                  <Text variant="body" importantForAccessibility="no" style={{ color: colors.danger.ink }}>✗</Text>
                  <Text variant="caption" style={{ flex: 1 }}>{error}</Text>
                  <Button variant="ghost" label="Retry" onPress={retry} />
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            !settled ? null : error ? <ErrorState message={error} onRetry={retry} /> : prompt ? null : (
              <EmptyState icon="sparkles" pigment="apricot" title="What are we building today?"
                message="Ask μcli to inspect, explain, debug, or change your workspace." actionLabel={`Mode: ${mode.label}`} onAction={onOpenModes} />
            )
          }
          ListFooterComponent={
            <View style={styles.footer}>
              {resolvedTrailing.length ? <View style={styles.crumbs}>{resolvedTrailing.map(r => <ResolvedLine key={r.id} record={r} />)}</View> : null}
              {streaming && waitingForFirstToken && !prompt ? <GeneratingIndicator label={sseConnected ? activityLabel : 'Reconnecting to session'} /> : null}
              {prompt ? (
                <InlinePrompt prompt={prompt} index={promptIndex} total={promptTotal} submitting={submitting} error={promptError}
                  onAnswer={(p, payload) => { void answer(p, payload); }} onCancel={p => { void cancel(p); }} onIndex={setPromptIndex} />
              ) : null}
            </View>
          }
        />
        {!settled && !historyCached ? (
          <View style={styles.settleOverlay} pointerEvents="none">
            <LoadingRing testID="chat-loading" label="Loading conversation" progress={historyLoading ? historyProgress : 1} />
          </View>
        ) : null}
        <ConversationStageRail messages={messages} activeMessageIndex={activeMessageIndex} hasMoreHistory={hasMore} loadingHistory={loadingOlder}
          onLoadOlder={loadOlderCheckpoints} onJump={jumpToCheckpoint} />
        {prompt && !atEnd ? (
          <View style={styles.needsYou} pointerEvents="box-none">
            <NeedsYouBanner testID="chat-needs-you" onPress={goToEnd} />
          </View>
        ) : null}
      </View>

      {mode.name === 'loop' ? <LoopMissionStrip refreshKey={`${focused}:${streaming}`} onOpen={() => navigateTo('Loop')} /> : null}
      {artifactsVisible ? <ArtifactStrip sessionName={activeSessionName} refreshKey={artifactRevision} /> : null}

      {queued.length ? (
        <View style={styles.queued} testID="chat-queued" accessibilityLabel="Messages waiting for the model">
          {queued.map(q => (
            <View key={q.id} style={[styles.queuedRow, { borderColor: colors.hairlineStrong }]} testID={`queued-${q.id}`}>
              <Text variant="caption" tone="ink3">Queued</Text>
              <Text variant="body" numberOfLines={2} style={styles.queuedText}>{q.text}</Text>
              <Button label="Cancel" variant="ghost" onPress={() => { void cancelQueued(q.id); }} testID={`queued-cancel-${q.id}`}
                accessibilityLabel={`Cancel queued message: ${q.text}`} />
            </View>
          ))}
        </View>
      ) : null}
      <Composer
        value={input}
        onChangeText={onInputChange}
        above={<NoteMentions value={input} onChangeText={onInputChange} />}
        onSend={() => { void send(); }}
        onStop={stop}
        busy={streaming}
        placeholder="Ask μcli anything…  / for commands"
        attachments={selectedAttachments.map(a => ({ id: a.attachment_id, name: a.name }))}
        onAttach={() => setAttachmentsOpen(true)}
        onRemoveAttachment={id => setSelectedAttachments(current => current.filter(a => a.attachment_id !== id))}
        slash={{ visible: completion.visible, items: completion.items, selectedIdx: completion.selectedIdx, onSelect: item => onAcceptCompletion(item as CompletionItem) }}
        foot={{
          mode: { name: mode.name, label: mode.label, onPress: onOpenModes },
          model: { label: activeModel || activeProvider || 'Model', onPress: onOpenSettings },
          effort: <EffortControl variant="chip" />,
          plan: { on: plan.planMode, onPress: plan.confirmTurnOff, busy: plan.busy },
          auto: { on: auto.yolo, onPress: () => { void auto.update(false); } },
          context: { fill, onPress: onOpenContext },
        }}
        transcribe={transcribe}
        hint={hint}
      />

      <AttachmentSheet visible={attachmentsOpen} sessionName={activeSessionName || ''} selected={selectedAttachments}
        onSelectedChange={setSelectedAttachments} onClose={() => setAttachmentsOpen(false)} />
    </KeyboardAvoidingView>
  );
}

function renderAssistantBody(message: ChatMessage, compact = false) {
  return message.streaming
    ? <Text variant={compact ? 'caption' : 'bodyLg'} tone={compact ? 'ink2' : 'ink'}>{message.text}</Text>
    : <Markdown variant={compact ? 'compact' : 'chat'}>{message.text}</Markdown>;
}

type MessageRowProps = {
  item: ChatMessage;
  /** Resolved prompts shown under this row. */
  crumbs?: ResolvedEntry[];
  receipt?: TurnReceipt;
  /** The running turn's newest text: a progress note, not the answer. */
  live: boolean;
  sessionName: string | null;
  onToggle: (id: string) => void;
  onVisualizationInteractionChange: (active: boolean) => void;
};

function sameMessageRow(a: MessageRowProps, b: MessageRowProps): boolean {
  const crumbs = a.crumbs === b.crumbs
    || (a.crumbs?.length || 0) === (b.crumbs?.length || 0) && (a.crumbs || []).every((entry, index) => entry === b.crumbs?.[index]);
  return crumbs && a.item === b.item && a.receipt === b.receipt && a.live === b.live && a.sessionName === b.sessionName
    && a.onToggle === b.onToggle && a.onVisualizationInteractionChange === b.onVisualizationInteractionChange;
}

// One transcript row. Streaming replaces one message several times a second; every other row
// keeps its message object, so it is not rendered again.
const MessageRow = React.memo(function MessageRow({ item, crumbs, receipt, live, sessionName, onToggle, onVisualizationInteractionChange }: MessageRowProps) {
  const { colors } = useTheme();
  const after = crumbs?.length ? <View style={styles.crumbs}>{crumbs.map(r => <ResolvedLine key={r.id} record={r} />)}</View> : null;

  if (item.role === 'visualization' && item.artifact && sessionName) {
    if (inlineMediaKind(item.artifact)) return <View style={styles.block}><MediaCard artifact={item.artifact} sessionName={sessionName} />{after}</View>;
    return <View style={styles.block}><VisualizationCard artifact={item.artifact} sessionName={sessionName} onInteractionChange={onVisualizationInteractionChange} />{after}</View>;
  }
  if (item.role === 'subagent_panel' && item.subagents?.length) {
    return <View style={styles.block}><SubagentActivityPanel agents={item.subagents} />{after}</View>;
  }
  if (item.role === 'command' && item.command) {
    const run = item.command;
    const tone = run.running ? colors.ink3 : run.ok ? colors.ok.ink : colors.danger.ink;
    return (
      <View style={[styles.command, { backgroundColor: colors.sunken, borderColor: colors.hairline }]} testID={`command-${item.id}`} accessibilityLabel={`Command ${run.input}`}>
        <View style={styles.commandHead}>
          <Text variant="monoSm" style={{ flex: 1, color: colors.ink }} numberOfLines={2} selectable>{run.input}</Text>
          <Text variant="caption" style={{ color: tone }}>{run.running ? '● running' : run.ok ? '✓ ok' : '✗ error'}</Text>
        </View>
        {run.message && !(run.output && run.message === run.output) ? <Text variant="body" tone="ink2" selectable>{run.message}</Text> : null}
        {run.output ? <Pre>{run.output}</Pre> : null}
        {after}
      </View>
    );
  }
  if (item.role === 'tool' && item.tool) {
    return <View style={styles.tool}><ToolCard call={item.tool} testID={`tool-card-${item.id}`} />{after}</View>;
  }
  if (item.role === 'collapse') {
    const label = activitySummary(item);
    return (
      <View style={styles.worked}>
        <Pressable onPress={() => onToggle(item.id)}
          scale={false} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: !!item.collapseOpen }} testID={`worked-${item.id}`}
          style={({ pressed }) => [styles.workedHead, { backgroundColor: pressed ? colors.hairline : colors.sunken }]}>
          <Text variant="label" tone="ink2" numeric style={{ flexShrink: 1 }}>{label}</Text>
          <Icon name={item.collapseOpen ? 'chevron-down' : 'chevron-right'} color={colors.ink3} />
        </Pressable>
        {item.collapseOpen ? (
          <View style={[styles.workedBody, { borderLeftColor: colors.hairline }]}>
            {interimRows(item.childTurns || []).map(row => (
              <View key={row.key} style={styles.workedRow}>
                {row.tools ? <ToolList items={row.tools} running={!!item.collapseLive} testID={`tool-list-${row.key}`} /> : renderAssistantBody(row.message!, true)}
              </View>
            ))}
            {after}
          </View>
        ) : null}
      </View>
    );
  }

  const isUser = item.role === 'user';
  return (
    <MessageHandoff phase={item.role === 'assistant' ? item.handoff : undefined}>
      <View style={[styles.msgRow, isUser ? styles.userRow : null]}>
        <View style={[isUser ? styles.userMessage : styles.assistantMessage, isUser ? { backgroundColor: colors.accent.wash } : null]}>
          {isUser ? <Text variant="bodyLg">{item.text}</Text> : live ? <StatusSheen text={item.text} testID={`live-status-${item.id}`} /> : renderAssistantBody(item)}
          {isUser && item.attachments?.length ? (
            <View style={styles.attachments}>
              {item.attachments.map(a => <Chip key={a.attachment_id} variant="meta" label={a.name} />)}
            </View>
          ) : null}
          {!isUser && receipt ? <TurnReceiptRow receipt={receipt} testID={`turn-receipt-${item.id}`} /> : null}
          {!isUser && item.text.length > 0 ? (
            <View style={styles.meta}>
              <View />
              <IconButton icon="copy" label="Copy message" onPress={() => { void Clipboard.setStringAsync(item.text); }} />
            </View>
          ) : null}
        </View>
      </View>
      {after}
    </MessageHandoff>
  );
}, sameMessageRow);

function MessageHandoff({ phase, children }: { phase?: ChatMessage['handoff']; children: React.ReactNode }) {
  const { reducedMotion } = useMotionPreference();
  const opacity = useRef(new Animated.Value(phase === 'entering' ? 0 : 1)).current;
  const translateY = useRef(new Animated.Value(phase === 'entering' ? 4 : 0)).current;
  useEffect(() => {
    const leaving = phase === 'leaving';
    const entering = phase === 'entering';
    if (!leaving && !entering) { opacity.setValue(1); translateY.setValue(0); return; }
    if (reducedMotion) { opacity.setValue(leaving ? 0 : 1); translateY.setValue(0); return; }
    Animated.parallel([
      Animated.timing(opacity, { toValue: leaving ? 0 : 1, duration: motion.small, easing: leaving ? easings.in : easings.out, useNativeDriver: true }),
      Animated.timing(translateY, { toValue: leaving ? -4 : 0, duration: motion.small, easing: leaving ? easings.in : easings.out, useNativeDriver: true }),
    ]).start();
  }, [opacity, phase, reducedMotion, translateY]);
  return <Animated.View style={{ opacity, transform: [{ translateY }] }}>{children}</Animated.View>;
}

// The activity row's overview: "Worked for 2m 4s · 14 steps · 38.2k tokens · $0.42".
export function activitySummary(item: ChatMessage): string {
  const children = item.childTurns || [];
  let steps = children.filter(m => m.role === 'tool').length;
  const stats = item.stats;
  if (stats && Number.isFinite(Number(stats.tool_calls))) steps = Math.max(steps, Number(stats.tool_calls));
  const parts = [`${steps} step${steps === 1 ? '' : 's'}`];
  const time = stats ? formatSeconds(Number(stats.wall_seconds)) : '';
  if (stats) {
    const tokens = (Number(stats.input) || 0) + (Number(stats.output) || 0);
    if (tokens) parts.push(`${formatTokenCount(tokens)} tokens`);
    if (Number(stats.cost) > 0) parts.push(formatUsd(Number(stats.cost)));
  }
  return `${item.collapseLive ? 'Working' : 'Worked'}${time ? ` for ${time}` : ''} · ${parts.join(' · ')}`;
}

const styles = StyleSheet.create({
  queued: { gap: spacing.xs, paddingHorizontal: spacing.lg, paddingBottom: spacing.xs },
  queuedRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, borderWidth: 1, borderStyle: 'dashed', borderRadius: radii.sm, paddingLeft: spacing.sm },
  queuedText: { flex: 1, minWidth: 0 },
  flex: { flex: 1 },
  timeline: { flex: 1, position: 'relative' },
  list: { paddingLeft: spacing.base, paddingRight: spacing['2xl'], paddingTop: spacing.lg, paddingBottom: spacing.md },
  listEmpty: { flexGrow: 1 },
  msgRow: { flexDirection: 'row', marginBottom: spacing.base },
  userRow: { justifyContent: 'flex-end' },
  userMessage: { maxWidth: '80%', paddingVertical: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radii.lg, borderBottomRightRadius: 6 },
  assistantMessage: { width: '100%', paddingTop: spacing.xs },
  meta: { minHeight: 26, marginTop: spacing.xs, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  attachments: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.sm },
  block: { marginBottom: spacing.base },
  tool: { marginBottom: spacing.sm },
  command: { marginBottom: spacing.base, padding: spacing.md, borderRadius: radii.md, borderWidth: StyleSheet.hairlineWidth, gap: spacing.xs },
  commandHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  worked: { marginBottom: spacing.md },
  workedHead: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radii.md, alignSelf: 'flex-start', maxWidth: '100%' },
  workedBody: { marginLeft: spacing.xs, marginTop: spacing.sm, paddingLeft: spacing.md, borderLeftWidth: 1, gap: spacing.xs },
  workedRow: { paddingVertical: spacing.xs },
  crumbs: { marginBottom: spacing.sm },
  inlineError: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm, paddingHorizontal: spacing.md, marginBottom: spacing.md, borderWidth: 1, borderRadius: radii.md },
  hidden: { opacity: 0 },
  settleOverlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  loadingOlder: { paddingVertical: spacing.sm, alignItems: 'center' },
  footer: { minHeight: 10, paddingTop: 2 },
  needsYou: { position: 'absolute', left: spacing.base, right: spacing['2xl'], bottom: spacing.sm },
  hintRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
});
