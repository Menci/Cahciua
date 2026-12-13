import { describe, expect, it } from 'vitest';

import { renderPrimaryDelta } from './primary-delta';
import type { PrimaryWatermark, SequencedPipelineEvent } from './primary-delta';
import type { CanonicalDeleteEvent, CanonicalEditEvent, CanonicalMessageEvent, CanonicalUser } from '../adaptation/types';

const alice = { id: '1', displayName: 'Alice', username: 'alice', isBot: false };
const bot = { id: '999', displayName: 'Cahciua', username: 'cahciua_bot', isBot: true };

const msgEvent = (
  id: number,
  messageId: string,
  text: string,
  receivedAtMs: number,
  extra: Partial<CanonicalMessageEvent> = {},
): SequencedPipelineEvent => ({
  id,
  event: {
    type: 'message',
    chatId: '-1001',
    messageId,
    receivedAtMs,
    timestampSec: Math.floor(receivedAtMs / 1000),
    utcOffsetMin: 0,
    sender: alice,
    content: [{ type: 'text', text }],
    attachments: [],
    ...extra,
  },
});

const editEvent = (
  id: number,
  messageId: string,
  text: string,
  receivedAtMs: number,
  sender: CanonicalUser = alice,
): SequencedPipelineEvent => ({
  id,
  event: {
    type: 'edit',
    chatId: '-1001',
    messageId,
    receivedAtMs,
    timestampSec: Math.floor(receivedAtMs / 1000),
    utcOffsetMin: 0,
    sender,
    content: [{ type: 'text', text }],
    attachments: [],
  } satisfies CanonicalEditEvent,
});

const deleteEvent = (
  id: number,
  messageIds: string[],
  receivedAtMs: number,
): SequencedPipelineEvent => ({
  id,
  event: {
    type: 'delete',
    chatId: '-1001',
    messageIds,
    receivedAtMs,
    timestampSec: Math.floor(receivedAtMs / 1000),
    utcOffsetMin: 0,
  } satisfies CanonicalDeleteEvent,
});

const joinText = (result: ReturnType<typeof renderPrimaryDelta>): string =>
  result.pieces.flatMap(piece => piece.type === 'text' ? [piece.text] : []).join('\n');

const EMPTY: PrimaryWatermark = { lastFedEventId: 0, lastFedEventMs: 0 };

describe('renderPrimaryDelta', () => {
  it('folds post-watermark edits and deletes in place without emitting delta tags', () => {
    const stream: SequencedPipelineEvent[] = [
      msgEvent(1, '10', 'first draft', 1000),
      editEvent(2, '10', 'edited draft', 1500),
      msgEvent(3, '11', 'will be deleted', 2000),
      deleteEvent(4, ['11'], 2500),
    ];

    const delta = renderPrimaryDelta(stream, EMPTY, { botUserId: '999' });
    const text = joinText(delta);

    expect(text).toContain('<message id="10"');
    expect(text).toContain('edited draft');
    expect(text).not.toContain('first draft');
    expect(text).toContain('<message id="11"');
    expect(text).toContain('deleted="true"');
    expect(text).not.toContain('<message-edited');
    expect(text).not.toContain('<message-deleted');
    expect(delta.nextWatermark).toEqual({ lastFedEventId: 4, lastFedEventMs: 2500 });
    expect(delta.hasExternalEvents).toBe(true);
  });

  it('appends <message-edited> and <message-deleted> for edits/deletes targeting pre-watermark messages', () => {
    const stream: SequencedPipelineEvent[] = [
      msgEvent(1, '10', 'original hello', 1000),
      msgEvent(2, '11', 'keep me then delete', 2000),
      editEvent(3, '10', 'edit v1', 3000),
      editEvent(4, '10', 'edit v2 final', 4000),
      editEvent(5, '11', 'edited before delete', 5000),
      deleteEvent(6, ['11'], 6000),
    ];

    const watermark: PrimaryWatermark = { lastFedEventId: 2, lastFedEventMs: 2000 };
    const delta = renderPrimaryDelta(stream, watermark, { botUserId: '999' });
    const text = joinText(delta);

    // Pre-watermark messages themselves are not re-emitted.
    expect(text).not.toContain('original hello');
    // Multiple edits to pre-watermark message 10 coalesce into the final version.
    expect(text).toContain('<message-edited id="10" sender="Alice (@alice)"');
    expect(text).toContain('edit v2 final');
    expect(text).not.toContain('edit v1');
    // Delete of pre-watermark message 11 supersedes its pending edit.
    expect(text).toContain('<message-deleted id="11"');
    expect(text).not.toContain('edited before delete');
    expect(delta.nextWatermark).toEqual({ lastFedEventId: 6, lastFedEventMs: 6000 });
  });

  it('suppresses isSelfSent messages and their userbot echo while keeping reply previews intact', () => {
    const stream: SequencedPipelineEvent[] = [
      msgEvent(1, '20', 'bot reply', 1000, { sender: bot, isSelfSent: true }),
      msgEvent(2, '20', 'bot reply', 1100, { sender: bot }),
      msgEvent(3, '21', 'thanks!', 2000, { replyToMessageId: '20' }),
    ];

    const first = renderPrimaryDelta(stream.slice(0, 2), EMPTY, { botUserId: '999' });
    expect(first.pieces).toEqual([]);
    expect(first.hasExternalEvents).toBe(false);

    const second = renderPrimaryDelta(stream, first.nextWatermark, { botUserId: '999' });
    const text = joinText(second);
    expect(text).toContain('<message id="21"');
    expect(text).toContain('<in-reply-to id="20" sender="Cahciua (@cahciua_bot)">bot reply</in-reply-to>');
    expect(text).toContain('thanks!');
    expect(second.hasExternalEvents).toBe(true);
  });

  it('masks blocked senders on new messages and suppresses their pre-watermark edits', () => {
    const blocked = { id: '666', displayName: 'Spammer', isBot: false };
    const stream: SequencedPipelineEvent[] = [
      msgEvent(1, '30', 'secret spam', 1000, { sender: blocked }),
      editEvent(2, '30', 'edited secret spam', 2000, blocked),
    ];

    const first = renderPrimaryDelta(stream.slice(0, 1), EMPTY, {
      botUserId: '999',
      blockedUserIds: new Set(['666']),
    });
    expect(joinText(first)).toContain('blocked="true"');
    expect(joinText(first)).not.toContain('secret spam');
    expect(first.hasExternalEvents).toBe(false);

    const second = renderPrimaryDelta(stream, first.nextWatermark, {
      botUserId: '999',
      blockedUserIds: new Set(['666']),
    });
    expect(second.pieces).toEqual([]);
    expect(second.hasExternalEvents).toBe(false);
  });
});
