import type {
  AgentSessionRecord,
  ChatAttachment,
  ChatEvent,
  ChatLinkPreview,
  ChatProfile,
  CompactionMeta,
  MessageSnapshot,
  ProbeLogRecord,
  StoredChatEvent,
} from '@cahciua/contracts';

import {
  appendAgentSessionEntries,
  createAgentSessionRecord,
  loadActiveAgentSession,
  loadAgentSessionEntries,
  updateAgentSessionRecord,
} from './agent-sessions';
import type {
  AgentSessionEntryRecord,
  CreateAgentSessionInput,
  UpdateAgentSessionPatch,
} from './agent-sessions';
import type { DB } from './client';
import { insertCompaction, loadLatestCompaction } from './compactions';
import type { CompactionRecord } from './compactions';
import {
  loadChatProfileBefore,
  loadEvents,
  loadEventsByMessageIds,
  loadLatestEventContent,
  loadMessageLinkPreviews,
  loadMessageSnapshot,
  persistEvent,
} from './events';
import { messageExists } from './messages';
import {
  loadLatestActivatedProbeDecision,
  loadLatestProcessedEventId,
  loadProbeCheckpoints,
  persistProbeLog,
} from './probe-logs';

export interface EventStore {
  loadEvents: (sinceMs?: number) => StoredChatEvent[];
  loadEventsByMessageIds: (messageIds: string[]) => StoredChatEvent[];
  persistEvent: (event: ChatEvent) => { id: number; deduplicatedEcho: boolean };
  loadMessageSnapshot: (messageId: string) => MessageSnapshot | undefined;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
  loadMessageLinkPreviews: (messageId: string) => ChatLinkPreview[] | undefined;
  messageExists: (messageId: string) => boolean;
  loadChatProfileBefore: (beforeMs: number) => ChatProfile | undefined;
}

export const createEventStore = (db: DB, chatId: string): EventStore => ({
  loadEvents: sinceMs => loadEvents(db, chatId, sinceMs),
  loadEventsByMessageIds: messageIds => loadEventsByMessageIds(db, chatId, messageIds),
  persistEvent: event => {
    if (event.chatId !== chatId)
      throw new Error(`Event chatId ${event.chatId} does not match EventStore chatId ${chatId}`);
    return persistEvent(db, event);
  },
  loadMessageSnapshot: messageId => loadMessageSnapshot(db, chatId, messageId),
  loadMessageAttachments: messageId => loadLatestEventContent(db, chatId, messageId)?.attachments,
  loadMessageLinkPreviews: messageId => loadMessageLinkPreviews(db, chatId, messageId),
  messageExists: messageId => messageExists(db, chatId, messageId),
  loadChatProfileBefore: beforeMs => loadChatProfileBefore(db, chatId, beforeMs),
});

export interface AgentSessionStore {
  loadActive: () => AgentSessionRecord | null;
  create: (input: Omit<CreateAgentSessionInput, 'chatId' | 'role'>) => AgentSessionRecord;
  update: (sessionId: number, patch: UpdateAgentSessionPatch) => void;
  loadEntries: (sessionId: number) => AgentSessionEntryRecord[];
  appendEntries: (sessionId: number, entries: AgentSessionEntryRecord[]) => void;
}

export const createAgentSessionStore = (
  db: DB,
  chatId: string,
  role = 'primary',
): AgentSessionStore => ({
  loadActive: () => loadActiveAgentSession(db, chatId, role),
  create: input => createAgentSessionRecord(db, { ...input, chatId, role }),
  update: (sessionId, patch) => updateAgentSessionRecord(db, sessionId, patch),
  loadEntries: sessionId => loadAgentSessionEntries(db, sessionId),
  appendEntries: (sessionId, entries) => appendAgentSessionEntries(db, sessionId, entries),
});

export interface ProbeStore {
  persistLog: (record: Omit<ProbeLogRecord, 'chatId'>) => void;
  loadCheckpoints: (sinceMs: number) => number[];
  loadLatestProcessedEventId: () => number;
  loadLatestActivatedDecision: () => 'send_message' | 'any' | null;
}

export const createProbeStore = (db: DB, chatId: string): ProbeStore => ({
  persistLog: record => persistProbeLog(db, { ...record, chatId }),
  loadCheckpoints: sinceMs => loadProbeCheckpoints(db, chatId, sinceMs),
  loadLatestProcessedEventId: () => loadLatestProcessedEventId(db, chatId),
  loadLatestActivatedDecision: () => loadLatestActivatedProbeDecision(db, chatId),
});

export interface CompactionStore {
  loadLatest: () => CompactionRecord | null;
  persist: (meta: CompactionMeta) => number;
}

export const createCompactionStore = (db: DB, chatId: string): CompactionStore => ({
  loadLatest: () => loadLatestCompaction(db, chatId),
  persist: meta => insertCompaction(db, chatId, meta),
});
