import { describe, expect, it } from 'vitest';

import type { TelegramUser } from './message';
import { createReactionTracker } from './reaction-tracker';

const alice: TelegramUser = { id: 'u1', firstName: 'Alice', username: 'alice', isBot: false };
const bob: TelegramUser = { id: 'u2', firstName: 'Bob', username: 'bob', isBot: false };

describe('createReactionTracker', () => {
  it('diffs actor additions, switches, removals, and ignores no-op duplicate packets', () => {
    const tracker = createReactionTracker();

    expect(tracker.applyUpdate('-1001', 10, [
      { reaction: { kind: 'emoji', emoji: '👍' }, actor: alice },
    ])).toEqual({
      added: [{ reaction: { kind: 'emoji', emoji: '👍' }, actor: alice }],
      removed: [],
    });

    expect(tracker.applyUpdate('-1001', 10, [
      { reaction: { kind: 'emoji', emoji: '👍' }, actor: alice },
    ])).toBeNull();

    expect(tracker.applyUpdate('-1001', 10, [
      { reaction: { kind: 'custom_emoji', customEmoji: { id: '99' } }, actor: alice },
      { reaction: { kind: 'emoji', emoji: '👍' }, actor: bob },
    ])).toEqual({
      added: [
        { reaction: { kind: 'custom_emoji', customEmoji: { id: '99' } }, actor: alice },
        { reaction: { kind: 'emoji', emoji: '👍' }, actor: bob },
      ],
      removed: [
        { reaction: { kind: 'emoji', emoji: '👍' }, actor: alice },
      ],
    });

    expect(tracker.applyUpdate('-1001', 10, [])).toEqual({
      added: [],
      removed: [
        { reaction: { kind: 'custom_emoji', customEmoji: { id: '99' } }, actor: alice },
        { reaction: { kind: 'emoji', emoji: '👍' }, actor: bob },
      ],
    });
  });

  it('tracks aggregate count deltas, seeded initial reactions, and bounded per-chat LRU eviction', () => {
    const tracker = createReactionTracker({ maxChats: 2, maxMessagesPerChat: 2 });

    tracker.seed('-1001', 1, [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 3 }]);
    expect(tracker.applyUpdate('-1001', 1, [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 5 }])).toEqual({
      added: [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 2 }],
      removed: [],
    });
    expect(tracker.applyUpdate('-1001', 1, [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 4 }])).toEqual({
      added: [],
      removed: [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 1 }],
    });

    tracker.seed('-1001', 2, [{ reaction: { kind: 'emoji', emoji: '👍' }, actor: alice }]);
    tracker.seed('-1001', 3, [{ reaction: { kind: 'emoji', emoji: '👍' }, actor: bob }]);
    expect(tracker.applyUpdate('-1001', 1, [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 4 }])).toEqual({
      added: [{ reaction: { kind: 'emoji', emoji: '🔥' }, count: 4 }],
      removed: [],
    });
  });
});
