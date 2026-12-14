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
  SubagentInboxMessage,
  SubagentRecord,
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
import {
  advanceChatLastProcessedEventId,
  isChatOffline,
  loadChatLastProcessedEventId,
  setChatOffline,
} from './chat-settings';
import { inTransaction } from './client';
import type { DB } from './client';
import { insertCompaction, loadLatestCompaction, loadLatestWindowAdvanceCompaction } from './compactions';
import type { CompactionRecord } from './compactions';
import {
  loadChatProfileBefore,
  loadEvents,
  loadEventsAfterId,
  loadEventsByMessageIds,
  loadLatestEventContent,
  loadLatestEventId,
  loadMessageLinkPreviews,
  loadMessageSnapshot,
  persistEvent,
} from './events';
import { messageExists } from './messages';
import {
  loadLatestProcessedEventId,
  loadProbeCheckpoints,
  persistProbeLog,
} from './probe-logs';
import {
  createSubagentRecord,
  insertSubagentMessage,
  loadActiveSubagents,
  loadLatestDeliveredSubagentMessageId,
  loadPendingSubagentMessages,
  loadRecentSubagents,
  loadRunningSubagents,
  loadSubagent,
  loadSubagentIds,
  loadSubagentMessages,
  markSubagentMessagesDeliveredUpTo,
  updateSubagentRecord,
} from './subagents';
import type {
  ActiveSubagentRecord,
  CreateSubagentInput,
  InsertSubagentMessageInput,
  UpdateSubagentPatch,
} from './subagents';
import { readToolOutputSlice, saveToolOutput } from './tool-outputs';
import type { SavedToolOutput, ToolOutputSlice } from './tool-outputs';

export interface EventStore {
  loadEvents: (sinceMs?: number) => StoredChatEvent[];
  loadEventsAfterId: (afterId: number) => StoredChatEvent[];
  loadLatestEventId: () => number;
  loadEventsByMessageIds: (messageIds: string[]) => StoredChatEvent[];
  persistEvent: (event: ChatEvent) => { id: number; deduplicatedEcho: boolean };
  loadMessageSnapshot: (messageId: string, beforeEventId?: number) => MessageSnapshot | undefined;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
  loadMessageLinkPreviews: (messageId: string) => ChatLinkPreview[] | undefined;
  messageExists: (messageId: string) => boolean;
  loadChatProfileBefore: (beforeMs: number) => ChatProfile | undefined;
}

export interface ToolOutputStore {
  save: (toolName: string, content: string) => SavedToolOutput;
  readSlice: (id: number, offsetChars: number, limitChars: number, maxBytes?: number) => ToolOutputSlice | null;
}

export const createEventStore = (db: DB, chatId: string): EventStore => ({
  loadEvents: sinceMs => loadEvents(db, chatId, sinceMs),
  loadEventsAfterId: afterId => loadEventsAfterId(db, chatId, afterId),
  loadLatestEventId: () => loadLatestEventId(db, chatId),
  loadEventsByMessageIds: messageIds => loadEventsByMessageIds(db, chatId, messageIds),
  persistEvent: event => {
    if (event.chatId !== chatId)
      throw new Error(`Event chatId ${event.chatId} does not match EventStore chatId ${chatId}`);
    return persistEvent(db, event);
  },
  loadMessageSnapshot: (messageId, beforeEventId) => loadMessageSnapshot(db, chatId, messageId, beforeEventId),
  loadMessageAttachments: messageId => loadLatestEventContent(db, chatId, messageId)?.attachments,
  loadMessageLinkPreviews: messageId => loadMessageLinkPreviews(db, chatId, messageId),
  messageExists: messageId => messageExists(db, chatId, messageId),
  loadChatProfileBefore: beforeMs => loadChatProfileBefore(db, chatId, beforeMs),
});

export const createToolOutputStore = (db: DB, chatId: string): ToolOutputStore => ({
  save: (toolName, content) => saveToolOutput(db, chatId, toolName, content),
  readSlice: (id, offsetChars, limitChars, maxBytes) => readToolOutputSlice(db, chatId, id, offsetChars, limitChars, maxBytes),
});

export interface AgentSessionStore {
  loadActive: () => AgentSessionRecord | null;
  create: (input: Omit<CreateAgentSessionInput, 'chatId' | 'role'>) => AgentSessionRecord;
  update: (sessionId: number, patch: UpdateAgentSessionPatch) => void;
  loadEntries: (sessionId: number) => AgentSessionEntryRecord[];
  appendEntries: (sessionId: number, entries: AgentSessionEntryRecord[]) => void;
  inTransaction: <T>(fn: () => T) => T;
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
  inTransaction: fn => inTransaction(db, fn),
});

export interface ProbeStore {
  persistLog: (record: Omit<ProbeLogRecord, 'chatId'>) => void;
  loadCheckpoints: (sinceMs: number) => number[];
  loadLatestProcessedEventId: () => number;
}

export const createProbeStore = (db: DB, chatId: string): ProbeStore => ({
  persistLog: record => persistProbeLog(db, { ...record, chatId }),
  loadCheckpoints: sinceMs => loadProbeCheckpoints(db, chatId, sinceMs),
  loadLatestProcessedEventId: () => loadLatestProcessedEventId(db, chatId),
});

export interface CompactionStore {
  loadLatest: () => CompactionRecord | null;
  loadLatestWindowAdvance: () => CompactionRecord | null;
  persist: (meta: CompactionMeta) => number;
}

export const createCompactionStore = (db: DB, chatId: string): CompactionStore => ({
  loadLatest: () => loadLatestCompaction(db, chatId),
  loadLatestWindowAdvance: () => loadLatestWindowAdvanceCompaction(db, chatId),
  persist: meta => insertCompaction(db, chatId, meta),
});

export interface SubagentStore {
  create: (input: Omit<CreateSubagentInput, 'chatId'>) => SubagentRecord;
  update: (subagentId: string, patch: UpdateSubagentPatch) => void;
  load: (subagentId: string) => SubagentRecord | null;
  loadRunning: () => SubagentRecord[];
  loadActive: () => ActiveSubagentRecord[];
  loadRecent: (limit?: number) => SubagentRecord[];
  loadIds: () => string[];
  insertMessage: (input: Omit<InsertSubagentMessageInput, 'chatId'>) => SubagentInboxMessage;
  loadMessages: (subagentId: string, afterMessageId?: number) => SubagentInboxMessage[];
  loadPendingMessages: (subagentId: string) => SubagentInboxMessage[];
  loadLatestDeliveredMessageId: (subagentId: string) => number;
  markMessagesDeliveredUpTo: (subagentId: string, upToMessageId: number) => void;
}

export const createSubagentStore = (db: DB, chatId: string): SubagentStore => ({
  create: input => createSubagentRecord(db, { ...input, chatId }),
  update: (subagentId, patch) => updateSubagentRecord(db, chatId, subagentId, patch),
  load: subagentId => loadSubagent(db, chatId, subagentId),
  loadRunning: () => loadRunningSubagents(db, chatId),
  loadActive: () => loadActiveSubagents(db, chatId),
  loadRecent: limit => loadRecentSubagents(db, chatId, limit),
  loadIds: () => loadSubagentIds(db, chatId),
  insertMessage: input => insertSubagentMessage(db, { ...input, chatId }),
  loadMessages: (subagentId, afterMessageId) => loadSubagentMessages(db, chatId, subagentId, afterMessageId),
  loadPendingMessages: subagentId => loadPendingSubagentMessages(db, chatId, subagentId),
  loadLatestDeliveredMessageId: subagentId => loadLatestDeliveredSubagentMessageId(db, chatId, subagentId),
  markMessagesDeliveredUpTo: (subagentId, upToMessageId) =>
    markSubagentMessagesDeliveredUpTo(db, chatId, subagentId, upToMessageId),
});

export interface ChatSettingsStore {
  isOffline: () => boolean;
  setOffline: (offline: boolean) => void;
  loadLastProcessedEventId: () => number;
  advanceLastProcessedEventId: (eventId: number) => void;
}

export const createChatSettingsStore = (db: DB, chatId: string): ChatSettingsStore => ({
  isOffline: () => isChatOffline(db, chatId),
  setOffline: offline => setChatOffline(db, chatId, offline),
  loadLastProcessedEventId: () => loadChatLastProcessedEventId(db, chatId),
  advanceLastProcessedEventId: eventId => advanceChatLastProcessedEventId(db, chatId, eventId),
});
