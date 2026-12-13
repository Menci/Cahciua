import { createPatch } from 'diff';

import { useLogger } from './config/logger';
import { createEmptyIC, reduce } from './projection';
import type { PipelineEvent, IntermediateContext } from './projection';
import { rcToXml, render, renderPrimaryDelta } from './rendering';
import type { PrimaryDeltaResult, PrimaryWatermark, RenderedContext, RenderParams, SequencedPipelineEvent } from './rendering';

export type { PipelineEvent } from './projection';

// Per-chat IC/RC state manager. Encapsulates the Projection → Rendering
// pipeline, debug dumping, diff logging, and append-only primary delta views.
//
// `getBlockedUserIds` is looked up per render so that a config-driven block
// change takes effect on the next re-render without any state migration —
// nothing is filtered at ingress or in storage; the rendering layer simply
// masks blocked senders' messages.
export const createPipeline = (
  renderParams: RenderParams,
  getBlockedUserIds: (chatId: string) => ReadonlySet<string> | undefined = () => undefined,
) => {
  const logger = useLogger('pipeline');
  const renderLogger = useLogger('rendering');

  const sessions = new Map<string, IntermediateContext>();
  const eventStreams = new Map<string, SequencedPipelineEvent[]>();
  const syntheticEventIds = new Map<string, number>();
  const renderedSessions = new Map<string, RenderedContext>();
  const cursors = new Map<string, number>();

  const nextEventId = (chatId: string, providedId?: number): number => {
    const current = syntheticEventIds.get(chatId) ?? 0;
    const id = providedId != null && providedId > 0 ? providedId : current + 1;
    syntheticEventIds.set(chatId, Math.max(current, id));
    return id;
  };

  // Base RenderParams for a chat: shared params + the per-chat block list.
  // Exposed so callers that render ad-hoc contexts (e.g. read_old_messages) use
  // the exact same sender/contact formatting and block rules as the live context.
  const getRenderParams = (chatId: string): RenderParams => {
    const blockedUserIds = getBlockedUserIds(chatId);
    return {
      ...renderParams,
      ...(blockedUserIds?.size ? { blockedUserIds } : {}),
    };
  };

  // Effective RenderParams additionally carry the per-chat compaction cursor, so
  // live renders exclude segments that were compacted away.
  const effectiveParams = (chatId: string): RenderParams => {
    const cursor = cursors.get(chatId);
    return {
      ...getRenderParams(chatId),
      ...(cursor != null ? { compactCursorMs: cursor } : {}),
    };
  };

  const logRendering = (sessionId: string, oldRC: RenderedContext | undefined, newRC: RenderedContext) => {
    if (!oldRC) return; // Skip full RC log on cold start — too noisy
    const oldXml = rcToXml(oldRC);
    const newXml = rcToXml(newRC);
    if (oldXml === newXml) return;
    const patch = createPatch(`RC(${sessionId})`, oldXml, newXml, 'before', 'after', { context: 3 });
    renderLogger.log(`RC diff:\n${patch}`);
  };

  // Push a single event through the pipeline: reduce IC → render RC → log diff.
  const pushEvent = (chatId: string, event: PipelineEvent, eventId?: number): RenderedContext => {
    const id = nextEventId(chatId, eventId);
    const stream = eventStreams.get(chatId) ?? [];
    stream.push({ id, event });
    eventStreams.set(chatId, stream);

    const oldIC = sessions.get(chatId) ?? createEmptyIC(chatId);
    const newIC = reduce(oldIC, event);
    sessions.set(chatId, newIC);

    const oldRC = renderedSessions.get(chatId);
    const newRC = render(newIC, effectiveParams(chatId));
    renderedSessions.set(chatId, newRC);
    logRendering(chatId, oldRC, newRC);

    return newRC;
  };

  // Cold-start replay: rebuild IC from persisted events, then render RC.
  const replayChat = (chatId: string, events: (PipelineEvent | SequencedPipelineEvent)[]): RenderedContext => {
    let ic = createEmptyIC(chatId);
    const stream: SequencedPipelineEvent[] = [];
    let maxId = 0;
    for (const item of events) {
      const sequenced: SequencedPipelineEvent = 'event' in item
        ? item
        : { id: ++maxId, event: item };
      maxId = Math.max(maxId, sequenced.id);
      stream.push(sequenced);
      ic = reduce(ic, sequenced.event);
    }
    syntheticEventIds.set(chatId, maxId);
    eventStreams.set(chatId, stream);
    sessions.set(chatId, ic);

    const rc = render(ic, effectiveParams(chatId));
    renderedSessions.set(chatId, rc);

    logger.withFields({ chatId, events: events.length, nodes: ic.nodes.length, users: ic.users.size }).log('Replayed session');
    return rc;
  };

  // Update compact cursor for a chat. Re-renders RC with the new cursor so
  // segments before the cursor are excluded.
  const setCompactCursor = (chatId: string, cursorMs: number): RenderedContext | undefined => {
    cursors.set(chatId, cursorMs);
    const ic = sessions.get(chatId);
    if (!ic) return;
    const oldRC = renderedSessions.get(chatId);
    const rc = render(ic, effectiveParams(chatId));
    renderedSessions.set(chatId, rc);
    logRendering(chatId, oldRC, rc);
    logger.withFields({ chatId, cursorMs }).log('Compact cursor updated');
    return rc;
  };

  const getPrimaryDelta = (chatId: string, after: PrimaryWatermark): PrimaryDeltaResult =>
    renderPrimaryDelta(eventStreams.get(chatId) ?? [], after, effectiveParams(chatId));

  const getLatestWatermark = (chatId: string): PrimaryWatermark => {
    const stream = eventStreams.get(chatId);
    if (!stream || stream.length === 0) return { lastFedEventId: 0, lastFedEventMs: 0 };
    const last = stream[stream.length - 1]!;
    return { lastFedEventId: last.id, lastFedEventMs: last.event.receivedAtMs };
  };

  const getCompactCursor = (chatId: string) => cursors.get(chatId);
  const getIC = (chatId: string) => sessions.get(chatId);
  const getRenderedChats = (): Array<[string, RenderedContext]> => [...renderedSessions.entries()];

  return {
    pushEvent,
    replayChat,
    setCompactCursor,
    getCompactCursor,
    getIC,
    getRenderParams,
    getRenderedChats,
    getPrimaryDelta,
    getLatestWatermark,
  };
};
