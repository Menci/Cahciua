import { plainPrompt } from '@cahciua/contracts';
import type { AgentSessionRole, TokenUsage } from '@cahciua/contracts';
import { callLlm, createLlmConversation, getLlmBackendKind } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type {
  DriverColdCompactionParams,
  DriverLiveCompactionParams,
  DriverLiveCompactionResult,
  HostStepSession,
  LlmStepDriver,
} from './types';

export interface CreateLlmDriverParams {
  readonly endpoint: LlmEndpoint;
  readonly chatId: string;
  readonly role: AgentSessionRole;
  readonly logger: Logger;
}

/** Thin host-step protocol driver backed by native `@cahciua/llm` SDK conversations. */
export const createLlmDriver = (params: CreateLlmDriverParams): LlmStepDriver => {
  const { endpoint, chatId, role, logger } = params;
  const kind = getLlmBackendKind(endpoint);
  const model = endpoint.model;
  const maxImagesAllowed = endpoint.maxImagesAllowed;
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
        getState: () => conv.getState(),
        drainPendingChunks: () => conv.drainPendingChunks(),
      };
    },

    async compactLive(req: DriverLiveCompactionParams): Promise<DriverLiveCompactionResult> {
      const conv = createLlmConversation({
        endpoint,
        system: req.systemPrompt,
        state: req.state,
        initialChunks: req.initialChunks,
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
      const summary = res.text.trim();
      if (res.toolCalls.length === 0 && summary.length > 0)
        return { ok: true, summary, usage: res.usage };
      return {
        ok: false,
        reason: res.toolCalls.length > 0
          ? `attempted ${res.toolCalls.length} tool call(s)`
          : 'returned empty text',
      };
    },

    async compactCold(req: DriverColdCompactionParams): Promise<{ readonly text: string; readonly usage: TokenUsage }> {
      const res = await callLlm({
        endpoint,
        system: req.systemPrompt,
        prompt: req.prompt,
        signal: req.signal,
        logger,
        label: `${role}:compact-cold`,
        promptCacheKey,
      });
      req.signal?.throwIfAborted();
      return { text: res.text.trim(), usage: res.usage };
    },

    async dispose(): Promise<void> {},
  };
};
