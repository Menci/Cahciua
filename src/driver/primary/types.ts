import type { PrimarySessionEntryRecord, PrimarySessionRecord } from '../../db/persistence';
import type { PrimaryWatermark, RenderedContentPiece, RenderedContext } from '../../rendering';
import type { ConversationEntry } from '../../unified-api/types';
import type { CahciuaTool } from '../tools';
import type { TurnResponseV2 } from '../types';

export interface PrimarySessionStore {
  loadSession: (chatId: string) => PrimarySessionRecord | null;
  upsertSession: (record: PrimarySessionRecord) => void;
  loadEntries: (chatId: string, generation: number) => Promise<PrimarySessionEntryRecord[]>;
  appendEntries: (
    chatId: string,
    generation: number,
    startSeq: number,
    entries: Array<{ modelName: string; entry: ConversationEntry }>,
  ) => Promise<void>;
  deleteEntriesBefore: (chatId: string, minGeneration: number) => void;
}

export interface PrimaryTurnDelta {
  pieces: RenderedContentPiece[];
  watermark: PrimaryWatermark;
  hasExternalContent: boolean;
}

export interface PrimarySeedContext {
  summary?: string;
  rc: RenderedContext;
  turnResponses: TurnResponseV2[];
  watermark: PrimaryWatermark;
  compactionCursorMs: number;
}

export interface PrimaryTurnHooks {
  onToolStart?: (toolName: string) => void;
  onSendMessageCompleted?: (stillWorking: boolean) => void;
  onToolEnd?: (toolName: string) => void;
  checkInterrupt: () => boolean;
  persistTurnResponse: (tr: TurnResponseV2) => Promise<void>;
  onProcessedAt: (timestampMs: number) => void;
}

export interface PrimaryTurnRequest {
  systemPrompt: string;
  tools: CahciuaTool[];
  delta: PrimaryTurnDelta;
  envelopeText: string;
  compactionCursorMs: number;
  getSeedContext: () => Promise<PrimarySeedContext>;
  hooks: PrimaryTurnHooks;
}

export interface PrimarySession {
  readonly adapterKind: string;
  readonly modelDisplayName: string;
  readonly supportsSteering: boolean;
  getWatermark: () => PrimaryWatermark;
  runTurn: (request: PrimaryTurnRequest) => Promise<void>;
  steer?: (delta: PrimaryTurnDelta) => Promise<boolean>;
  reset: (compactionCursorMs: number) => Promise<void>;
  dispose: () => Promise<void>;
}

export const EMPTY_WATERMARK: PrimaryWatermark = {
  lastFedEventId: 0,
  lastFedEventMs: 0,
};

export const createMemoryPrimarySessionStore = (): PrimarySessionStore => {
  const sessions = new Map<string, PrimarySessionRecord>();
  const entries = new Map<string, Array<{ generation: number; record: PrimarySessionEntryRecord }>>();

  return {
    loadSession: chatId => sessions.get(chatId) ?? null,
    upsertSession: record => {
      sessions.set(record.chatId, { ...record });
    },
    loadEntries: async (chatId, generation) =>
      (entries.get(chatId) ?? [])
        .filter(row => row.generation === generation)
        .map(row => row.record)
        .sort((a, b) => a.seq - b.seq),
    appendEntries: async (chatId, generation, startSeq, batch) => {
      const list = entries.get(chatId) ?? [];
      for (let i = 0; i < batch.length; i++) {
        list.push({
          generation,
          record: {
            seq: startSeq + i,
            modelName: batch[i]!.modelName,
            entry: batch[i]!.entry,
          },
        });
      }
      entries.set(chatId, list);
    },
    deleteEntriesBefore: (chatId, minGeneration) => {
      const list = entries.get(chatId);
      if (!list) return;
      entries.set(chatId, list.filter(row => row.generation >= minGeneration));
    },
  };
};
