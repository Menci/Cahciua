import { evaluateLiveCompactionOutput, plainPrompt } from '@cahciua/contracts';
import type {
  AgentSessionRole,
  DriverColdCompactionParams,
  DriverLiveCompactionParams,
  DriverLiveCompactionResult,
  HostStepSession,
  LlmStepDriver,
  TokenUsage,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { callLlm, createLlmConversation, getLlmBackendKind } from './client';
import type { LlmEndpoint } from './types';

export interface CreateLlmDriverParams {
  readonly endpoint: LlmEndpoint;
  readonly chatId: string;
  readonly role: AgentSessionRole;
  readonly logger: Logger;
}

/** Thin host-step `AgentDriver` backed by native `@cahciua/llm` SDK conversations. */
export const createLlmDriver = (params: CreateLlmDriverParams): LlmStepDriver => {
  const { endpoint, chatId, role, logger } = params;
  const kind = getLlmBackendKind(endpoint);
  const model = endpoint.model;
  const maxImagesAllowed = endpoint.images?.maxCount;
  const promptCacheKey = `${chatId}:${role}`;

  return {
    mode: 'host_step',
    kind,
    model,
    ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),

    openSession({ systemPrompt, state, initialChunks }): HostStepSession {
      const conv = createLlmConversation({
        endpoint,
        system: systemPrompt,
        state,
        initialChunks,
        logger,
        promptCacheKey,
      });
      return {
        step: ({ userPrompt, tools, signal }) => conv.step({
          ...(userPrompt ? { userPrompt } : {}),
          tools,
          signal,
          label: role,
          dumpId: `${chatId}-${role}-${Date.now()}`,
        }),
        recordToolResults: results => conv.recordToolResults(results),
        recordToolNotifications: notifications => conv.recordToolNotifications(notifications),
        getState: () => conv.getState(),
        drainPendingChunks: () => conv.drainPendingChunks(),
      };
    },

    async compactLive(req: DriverLiveCompactionParams): Promise<DriverLiveCompactionResult> {
      const conv = createLlmConversation({
        endpoint,
        system: req.systemPrompt,
        state: req.state,
        initialChunks: req.loadChunks(),
        logger,
        promptCacheKey,
      });
      const res = await conv.step({
        userPrompt: plainPrompt([{ kind: 'text', text: req.prompt }]),
        tools: req.toolSchemas,
        signal: req.signal,
        label: `${role}:compact-live`,
        dumpId: `${chatId}-${role}-compact-live-${Date.now()}`,
      });
      req.signal?.throwIfAborted();
      return evaluateLiveCompactionOutput({
        text: res.text,
        usage: res.usage,
        rejectedTools: res.toolCalls.map(c => c.name),
      });
    },

    async compactCold(req: DriverColdCompactionParams): Promise<{ readonly text: string; readonly usage: TokenUsage }> {
      const res = await callLlm({
        endpoint,
        system: req.systemPrompt,
        prompt: req.prompt,
        signal: req.signal,
        logger,
        label: `${role}:compact-cold`,
      });
      req.signal?.throwIfAborted();
      return { text: res.text.trim(), usage: res.usage };
    },

    async dispose(): Promise<void> {},
  };
};
