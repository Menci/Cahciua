import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createChatTypingController } from './typing';

const logger = createLogg('typing-test');

describe('ChatTypingController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays quiet on 1-step exits and starts pulsing from step 2 until run end', () => {
    vi.useFakeTimers();
    const sendTypingAction = vi.fn(async () => {});
    const typing = createChatTypingController({
      enabled: true,
      sendTypingAction,
      intervalMs: 4_000,
      logger,
    });

    // 1-step turn ending without continuation never sends typing.
    typing.onStepCompleted(1, false);
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).not.toHaveBeenCalled();
    typing.onRunEnded();

    // Multi-step turn starts pulsing immediately when step 1 continues into step 2.
    typing.onStepCompleted(1, true);
    expect(sendTypingAction).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(2);

    // Subsequent step completions do not duplicate timers.
    typing.onStepCompleted(2, true);
    vi.advanceTimersByTime(4_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(3);

    // Run end stops pulsing and resets eligibility for the next run.
    typing.onRunEnded();
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(3);

    typing.onStepCompleted(1, false);
    expect(sendTypingAction).toHaveBeenCalledTimes(3);
  });

  it('suppresses typing during send_message and only resumes when stillWorking is true', () => {
    vi.useFakeTimers();
    const sendTypingAction = vi.fn(async () => {});
    const typing = createChatTypingController({
      enabled: true,
      sendTypingAction,
      intervalMs: 4_000,
      logger,
    });

    // Enter step 2 -> typing pulses once.
    typing.onStepCompleted(1, true);
    expect(sendTypingAction).toHaveBeenCalledTimes(1);

    // send_message(still_working: true) pauses while running and resumes on completion.
    typing.onSendMessageStarted();
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(1);

    typing.onSendMessageEnded(true);
    expect(sendTypingAction).toHaveBeenCalledTimes(2);

    // send_message(still_working: false) pauses and remains suppressed after completion.
    typing.onSendMessageStarted();
    typing.onSendMessageEnded(false);
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(2);

    typing.onRunEnded();
  });

  it('respects step-1 send_message suppression and batched send_message calls', () => {
    vi.useFakeTimers();
    const sendTypingAction = vi.fn(async () => {});
    const typing = createChatTypingController({
      enabled: true,
      sendTypingAction,
      intervalMs: 4_000,
      logger,
    });

    // Step 1 sends a final message alongside another continuing tool: stays suppressed entering step 2.
    typing.onSendMessageStarted();
    typing.onSendMessageEnded(false);
    typing.onStepCompleted(1, true);
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).not.toHaveBeenCalled();
    typing.onRunEnded();

    // Step 1 send_message with stillWorking=true (or guard rejection) allows step 2 to start pulsing.
    typing.onSendMessageStarted();
    typing.onSendMessageEnded(true);
    typing.onStepCompleted(1, true);
    expect(sendTypingAction).toHaveBeenCalledTimes(1);

    // Two batched send_message calls: ending the first with stillWorking=true must not pulse while the second is in flight.
    typing.onSendMessageStarted();
    typing.onSendMessageStarted();
    typing.onSendMessageEnded(true);
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(1);

    typing.onSendMessageEnded(false);
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).toHaveBeenCalledTimes(1);

    typing.onRunEnded();
  });

  it('never sends typing when disabled', () => {
    vi.useFakeTimers();
    const sendTypingAction = vi.fn(async () => {});
    const typing = createChatTypingController({
      enabled: false,
      sendTypingAction,
      intervalMs: 4_000,
      logger,
    });

    typing.onStepCompleted(1, true);
    vi.advanceTimersByTime(10_000);
    expect(sendTypingAction).not.toHaveBeenCalled();
    typing.onRunEnded();
  });
});
