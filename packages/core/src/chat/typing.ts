import type { Logger } from '@guiiai/logg';

export interface CreateTypingControllerParams {
  readonly enabled: boolean;
  readonly sendTypingAction: () => Promise<void>;
  readonly intervalMs?: number;
  readonly logger: Logger;
}

/**
 * Sealed typing-indicator pulse controller driven by turn lifecycle hooks
 * (`start` / `stop`), completely decoupled from tool result flags.
 */
export interface ChatTypingController {
  start: () => void;
  stop: () => void;
}

const DEFAULT_TYPING_INTERVAL_MS = 4_000;

export const createChatTypingController = (
  params: CreateTypingControllerParams,
): ChatTypingController => {
  const intervalMs = params.intervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
  const log = params.logger.withContext('typing');
  let timer: ReturnType<typeof setInterval> | null = null;
  let active = false;

  const pulse = (): void => {
    void params.sendTypingAction().catch(error => {
      log.withError(error).debug('Typing action pulse failed');
    });
  };

  return {
    start(): void {
      if (!params.enabled || active) return;
      active = true;
      pulse();
      timer = setInterval(pulse, intervalMs);
    },

    stop(): void {
      if (!active) return;
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
};
