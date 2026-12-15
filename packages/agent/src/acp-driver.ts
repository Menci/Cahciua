import type { AcpConversation, AcpEndpoint, AcpRuntime } from '@cahciua/acp';
import { plainPrompt } from '@cahciua/contracts';
import type { ContentPart, TokenUsage, ToolSchema } from '@cahciua/contracts';

import type {
  AcpTurnDriver,
  DriverColdCompactionParams,
  DriverLiveCompactionParams,
  DriverLiveCompactionResult,
  RemoteToolCallRequest,
  RemoteTurnSession,
} from './types';

export interface CreateAcpDriverParams {
  readonly endpoint: AcpEndpoint;
  readonly acp: AcpRuntime;
}

interface HeldConversation {
  readonly conv: AcpConversation;
  readonly systemPrompt: string;
  readonly toolsKey: string;
}

const buildToolsKey = (tools: readonly ToolSchema[]): string =>
  tools.map(t => t.name).join('\0');

/**
 * Thin remote-turn protocol driver wrapping `@cahciua/acp`. Reuses an attached
 * `AcpConversation` across warm turns without per-turn `session/resume` churn,
 * binds the active turn's `onToolCall` handler strictly within `runTurn`, and
 * avoids double-closing remote sessions during reset/teardown.
 */
export const createAcpDriver = (params: CreateAcpDriverParams): AcpTurnDriver => {
  const { endpoint, acp } = params;
  const kind = `acp:${endpoint.name}` as const;
  const model = endpoint.model ?? endpoint.name;
  const maxImagesAllowed = endpoint.maxImagesAllowed;

  let held: HeldConversation | null = null;
  let activeToolHandler: ((req: RemoteToolCallRequest) => Promise<readonly ContentPart[]>) | null = null;

  const closeHeld = async (closeRemote: boolean): Promise<string | null> => {
    const current = held;
    held = null;
    activeToolHandler = null;
    if (!current) return null;
    const closedState = current.conv.getState();
    await current.conv.close({ closeRemote });
    return closedState;
  };

  const canReuseHeld = (systemPrompt: string, state: string | null, toolsKey: string): boolean =>
    held !== null
    && held.conv.isHealthy()
    && held.systemPrompt === systemPrompt
    && held.toolsKey === toolsKey
    && state !== null
    && held.conv.getState() === state;

  const wrapConversation = (conv: AcpConversation): RemoteTurnSession => ({
    async runTurn(prompt, options) {
      activeToolHandler = options.onToolCall;
      try {
        const res = await conv.runTurn(prompt, {
          signal: options.signal,
          onSendEntered: options.onSendEntered,
        });
        return {
          stopReason: res.stopReason,
          text: res.text,
          usage: res.usage,
        };
      } finally {
        activeToolHandler = null;
      }
    },
    steer: prompt => conv.steer(prompt),
    getState: () => conv.getState(),
    isHealthy: () => conv.isHealthy(),
  });

  return {
    mode: 'remote_turn',
    kind,
    model,
    ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
    isContinuationValid: state => state !== null && state.length > 0,

    async acquireSession({ systemPrompt, state, tools }): Promise<RemoteTurnSession> {
      const toolsKey = buildToolsKey(tools);
      if (canReuseHeld(systemPrompt, state, toolsKey))
        return wrapConversation(held!.conv);

      await closeHeld(false);
      const conv = acp.openConversation({
        endpoint,
        state,
        systemPrompt,
        toolMode: {
          kind: 'interactive',
          tools,
          callTool: async (name, args, signal) => {
            const handler = activeToolHandler;
            if (!handler)
              throw new Error(`ACP tool call "${name}" rejected: no active turn`);
            return await handler({ name, args, signal });
          },
        },
      });
      held = { conv, systemPrompt, toolsKey };
      return wrapConversation(conv);
    },

    async compactLive(req: DriverLiveCompactionParams): Promise<DriverLiveCompactionResult> {
      if (!req.state)
        return { ok: false, reason: 'missing ACP backend state' };

      const toolsKey = buildToolsKey(req.toolSchemas);
      if (canReuseHeld(req.systemPrompt, req.state, toolsKey)) {
        const res = await held!.conv.runTurn(
          plainPrompt([{ kind: 'text', text: req.prompt }]),
          { signal: req.signal, refuseAllTools: true },
        );
        req.signal?.throwIfAborted();
        const summary = res.text.trim();
        if (res.refusedToolCalls.length === 0 && summary.length > 0)
          return { ok: true, summary, usage: res.usage };
        return {
          ok: false,
          reason: res.refusedToolCalls.length > 0
            ? `attempted refused tools (${res.refusedToolCalls.join(', ')})`
            : 'returned empty text',
        };
      }

      await closeHeld(false);
      const conv = acp.openConversation({
        endpoint,
        state: req.state,
        systemPrompt: req.systemPrompt,
        toolMode: { kind: 'refuse_all', tools: req.toolSchemas },
      });
      try {
        const res = await conv.runTurn(
          plainPrompt([{ kind: 'text', text: req.prompt }]),
          { signal: req.signal },
        );
        req.signal?.throwIfAborted();
        const summary = res.text.trim();
        if (res.refusedToolCalls.length === 0 && summary.length > 0)
          return { ok: true, summary, usage: res.usage };
        return {
          ok: false,
          reason: res.refusedToolCalls.length > 0
            ? `attempted refused tools (${res.refusedToolCalls.join(', ')})`
            : 'returned empty text',
        };
      } finally {
        await conv.close({ closeRemote: false });
      }
    },

    async compactCold(req: DriverColdCompactionParams): Promise<{ readonly text: string; readonly usage: TokenUsage }> {
      const conv = acp.openConversation({
        endpoint,
        systemPrompt: req.systemPrompt,
        toolMode: { kind: 'none' },
      });
      try {
        const res = await conv.runTurn(req.prompt, { signal: req.signal });
        req.signal?.throwIfAborted();
        return { text: res.text.trim(), usage: res.usage };
      } finally {
        await conv.close({ closeRemote: true });
      }
    },

    async terminateContinuation(persistedState: string | null): Promise<void> {
      const closedState = await closeHeld(true);
      if (persistedState && persistedState !== closedState)
        await acp.terminateSession(endpoint, persistedState);
    },

    async dispose(options?: { readonly closeRemote?: boolean }): Promise<void> {
      await closeHeld(options?.closeRemote ?? false);
    },
  };
};
