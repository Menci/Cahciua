import type { Logger } from '@guiiai/logg';

export interface CreateTypingControllerParams {
  readonly enabled: boolean;
  readonly sendTypingAction: () => Promise<void>;
  readonly intervalMs?: number;
  readonly logger: Logger;
}

/**
 * Deferred typing-indicator pulse controller: stays quiet through step 1
 * (eliminating false "typing..." flashes on silent, react-only, or single-step
 * reply turns), starts pulsing only once step 1 completes and continues into
 * step 2, suppresses immediately when `send_message` begins, and resumes only
 * when `send_message` ends with `stillWorking: true`.
 */
export interface ChatTypingController {
  onStepCompleted: (stepNumber: number, willContinue: boolean) => void;
  onSendMessageStarted: () => void;
  onSendMessageEnded: (stillWorking: boolean) => void;
  onRunEnded: () => void;
}

const DEFAULT_TYPING_INTERVAL_MS = 4_000;

export const createChatTypingController = (
  params: CreateTypingControllerParams,
): ChatTypingController => {
  const intervalMs = params.intervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
  const log = params.logger.withContext('typing');
  let timer: ReturnType<typeof setInterval> | null = null;
  let active = false;
  let eligible = false;
  let activeSendCount = 0;
  let suppressed = false;

  const pulse = (): void => {
    void params.sendTypingAction().catch(error => {
      log.withError(error).debug('Typing action pulse failed');
    });
  };

  const stopLoop = (): void => {
    if (!active) return;
    active = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const sync = (): void => {
    const shouldSend = params.enabled && eligible && activeSendCount === 0 && !suppressed;
    if (shouldSend) {
      if (active) return;
      active = true;
      pulse();
      timer = setInterval(pulse, intervalMs);
    } else {
      stopLoop();
    }
  };

  return {
    onStepCompleted(stepNumber: number, willContinue: boolean): void {
      if (stepNumber !== 1 || !willContinue) return;
      eligible = true;
      sync();
    },

    onSendMessageStarted(): void {
      activeSendCount += 1;
      suppressed = true;
      sync();
    },

    onSendMessageEnded(stillWorking: boolean): void {
      if (activeSendCount > 0) activeSendCount -= 1;
      suppressed = !stillWorking;
      sync();
    },

    onRunEnded(): void {
      eligible = false;
      activeSendCount = 0;
      suppressed = false;
      stopLoop();
    },
  };
};
