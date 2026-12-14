import type { ChatProfile, ChatUser, ProfileAvatar, StoredChatEvent } from '@cahciua/contracts';
import { describe, expect, it, vi } from 'vitest';

import { createChatProfilePass } from './chat-profile';
import { segmentsToXml } from '../format';
import { buildContext, buildContextWithImageBudget } from '../project';

const alice: ChatUser = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false };
const bob: ChatUser = { id: 'u2', displayName: 'Bob', username: 'bob', isBot: false };
const bot: ChatUser = { id: 'bot1', displayName: 'Cahciua', isBot: true };

const makeMsg = (
  id: number,
  messageId: string,
  text: string,
  sender: ChatUser = alice,
  receivedAtMs = id * 1_000,
): StoredChatEvent => ({
  id,
  event: {
    chatId: '-1001',
    receivedAtMs,
    timestampSec: Math.floor(receivedAtMs / 1_000),
    utcOffsetMin: 480,
    payload: {
      type: 'message',
      messageId,
      sender,
      content: [{ type: 'text', text }],
      plainText: text,
      attachments: [],
    },
  },
});

const makeChatProfile = (
  id: number,
  profile: ChatProfile,
  opts: { actor?: ChatUser; origin?: 'live' | 'sync'; receivedAtMs?: number; utcOffsetMin?: number } = {},
): StoredChatEvent => {
  const receivedAtMs = opts.receivedAtMs ?? id * 1_000;
  return {
    id,
    event: {
      chatId: '-1001',
      receivedAtMs,
      timestampSec: Math.floor(receivedAtMs / 1_000),
      utcOffsetMin: opts.utcOffsetMin ?? 480,
      payload: {
        type: 'chat_profile',
        profile,
        ...(opts.actor ? { actor: opts.actor } : {}),
        origin: opts.origin ?? 'live',
      },
    },
  };
};

describe('createChatProfilePass', () => {
  const thumb1Raw = Buffer.from('chat-avatar-webp-1');
  const thumb2Raw = Buffer.from('chat-avatar-webp-2');
  const avatar1: ProfileAvatar = {
    photoId: '555001',
    thumbnailWebp: thumb1Raw.toString('base64'),
    width: 320,
    height: 320,
  };
  const avatar2: ProfileAvatar = {
    photoId: '555002',
    thumbnailWebp: thumb2Raw.toString('base64'),
    width: 640,
    height: 640,
  };
  const avatars = new Map<string, ProfileAvatar>([
    [avatar1.photoId, avatar1],
    [avatar2.photoId, avatar2],
  ]);

  it('emits <chat-profile> on window start with title, avatar (native & budget downgrade), and full pinned message', async () => {
    const initialProfile: ChatProfile = {
      title: 'Engineering Lounge',
      avatarPhotoId: avatar1.photoId,
      pinnedMessage: {
        messageId: '42',
        sender: alice,
        plainText: 'Read the rules & be kind',
        timestampSec: 1_700_000_000,
      },
    };
    const initialChatProfile = {
      chatId: '-1001',
      profile: initialProfile,
      cursorMs: 1_700_000_050_000,
      utcOffsetMin: 480,
    };
    const events: StoredChatEvent[] = [
      makeMsg(10, '100', 'hello', bob, 1_700_000_100_000),
    ];

    const nativeRes = buildContext(events, {
      compactCursorMs: 1_700_000_050_000,
      initialChatProfile,
      lookupAvatar: id => avatars.get(id) ?? null,
    });

    const profileSeg = nativeRes.segments[0]!;
    expect(profileSeg.receivedAtMs).toBe(1_700_000_050_000);
    expect(profileSeg.content[0]).toEqual({
      type: 'text',
      text: [
        '<chat-profile title="Engineering Lounge" t="2023-11-15T06:14:10+08:00">',
        '<attachment type="photo" size="320x320" file-id="chat-avatar:-1001:555001"/>',
        '<pinned-message id="42" sender="Alice (@alice)" t="2023-11-15T06:13:20+08:00">Read the rules &amp; be kind</pinned-message>',
        '</chat-profile>',
      ].join('\n'),
    });
    expect(profileSeg.content[1]).toEqual({
      type: 'image',
      data: thumb1Raw,
      mimeType: 'image/webp',
    });

    const describeImage = vi.fn(async () => 'A minimalist blue gear icon');
    const textModeRes = await buildContextWithImageBudget(events, {
      compactCursorMs: 1_700_000_050_000,
      initialChatProfile,
      lookupAvatar: id => avatars.get(id) ?? null,
    }, {
      imageBudget: { maxImagesAllowed: 0, describeImage },
    });
    expect(describeImage).toHaveBeenCalledExactlyOnceWith({
      buffer: thumb1Raw,
      caption: 'Chat profile avatar',
    });
    expect(textModeRes.segments[0]!.content).toEqual([{
      type: 'text',
      text: [
        '<chat-profile title="Engineering Lounge" t="2023-11-15T06:14:10+08:00">',
        '<image type="photo" size="320x320" file-id="chat-avatar:-1001:555001">A minimalist blue gear icon</image>',
        '<pinned-message id="42" sender="Alice (@alice)" t="2023-11-15T06:13:20+08:00">Read the rules &amp; be kind</pinned-message>',
        '</chat-profile>',
      ].join('\n'),
    }]);
  });

  it('diffs mid-window updates, omits body for in-window pins while restating out-of-window pins, and renders removed flags', async () => {
    const initial: ChatProfile = { title: 'Initial Group', avatarPhotoId: avatar1.photoId };
    const events: StoredChatEvent[] = [
      makeChatProfile(1, initial, { origin: 'sync' }),
      makeMsg(2, '10', 'in-window announcement', alice),
      makeChatProfile(3, {
        ...initial,
        pinnedMessage: { messageId: '10', sender: alice, plainText: 'in-window announcement', timestampSec: 2 },
      }, { actor: alice, origin: 'live' }),
      makeMsg(4, '11', 'noted', bob),
      makeChatProfile(5, {
        title: 'Renamed & Active',
        avatarPhotoId: avatar2.photoId,
        pinnedMessage: { messageId: '5', sender: bob, plainText: 'Old rules', timestampSec: 1 },
      }, { actor: bob, origin: 'live' }),
      makeMsg(6, '12', 'nice icon', alice),
      makeChatProfile(7, { title: 'Renamed & Active' }, { actor: alice, origin: 'live' }),
    ];

    const res = await buildContextWithImageBudget(events, {
      lookupAvatar: id => avatars.get(id) ?? null,
    }, {
      imageBudget: {
        maxImagesAllowed: 1,
        describeImage: async () => 'Old group crest',
      },
    });
    const xml = segmentsToXml(res.segments);

    expect(xml).toContain([
      '<chat-profile title="Initial Group" t="1970-01-01T08:00:01+08:00">',
      '<image type="photo" size="320x320" file-id="chat-avatar:-1001:555001">Old group crest</image>',
      '</chat-profile>',
    ].join('\n'));
    expect(xml).toContain([
      '<event type="chat_updated" actor="Alice (@alice)" t="1970-01-01T08:00:03+08:00">',
      '<pinned-message id="10"/>',
      '</event>',
    ].join('\n'));
    expect(xml).toContain([
      '<event type="chat_updated" actor="Bob (@bob)" t="1970-01-01T08:00:05+08:00" from_title="Initial Group" to_title="Renamed &amp; Active">',
      '<attachment type="photo" size="640x640" file-id="chat-avatar:-1001:555002"/>',
      '<pinned-message id="5" sender="Bob (@bob)" t="1970-01-01T08:00:01+08:00">Old rules</pinned-message>',
      '</event>',
    ].join('\n'));
    expect(xml).toContain(
      '<event type="chat_updated" actor="Alice (@alice)" t="1970-01-01T08:00:07+08:00" avatar="removed" pinned="removed"/>',
    );

    const zeroRes = await buildContextWithImageBudget(events, {
      lookupAvatar: id => avatars.get(id) ?? null,
    }, {
      imageBudget: {
        maxImagesAllowed: 0,
        describeImage: async ({ buffer }) =>
          buffer.equals(thumb2Raw) ? 'A glowing campfire emblem' : 'Old group crest',
      },
    });
    expect(segmentsToXml(zeroRes.segments)).toContain([
      '<event type="chat_updated" actor="Bob (@bob)" t="1970-01-01T08:00:05+08:00" from_title="Initial Group" to_title="Renamed &amp; Active">',
      '<image type="photo" size="640x640" file-id="chat-avatar:-1001:555002">A glowing campfire emblem</image>',
      '<pinned-message id="5" sender="Bob (@bob)" t="1970-01-01T08:00:01+08:00">Old rules</pinned-message>',
      '</event>',
    ].join('\n'));
  });

  it('does not duplicate <chat-profile> on warm deltas, preserves frozen prefixes, and folds consecutive unfrozen churn', () => {
    const initialProfile: ChatProfile = {
      title: 'Alpha',
      pinnedMessage: { messageId: '1', sender: alice, plainText: 'Pinned v1', timestampSec: 1 },
    };
    const params = {
      compactCursorMs: 5_000,
      initialChatProfile: {
        chatId: '-1001',
        profile: initialProfile,
        cursorMs: 5_000,
        utcOffsetMin: 480,
      },
      botUserId: 'bot1',
    };

    const turn1Events: StoredChatEvent[] = [
      makeChatProfile(10, { ...initialProfile, title: 'Beta' }, { actor: alice, receivedAtMs: 6_000 }),
      makeChatProfile(11, { ...initialProfile, title: 'Gamma' }, { actor: bob, receivedAtMs: 7_000 }),
    ];
    const probe1 = buildContext(turn1Events, params, { frozenCheckpoints: [] });
    const xml1 = segmentsToXml(probe1.segments);
    expect(xml1.match(/<chat-profile /g)).toHaveLength(1);
    expect(xml1.match(/<event type="chat_updated"/g)).toHaveLength(1);
    expect(xml1).toContain('from_title="Alpha" to_title="Gamma"');
    expect(probe1.hasExternalEvents).toBe(true);

    const turn2Events: StoredChatEvent[] = [
      ...turn1Events,
      makeChatProfile(12, { ...initialProfile, title: 'Delta' }, { actor: alice, receivedAtMs: 8_000 }),
      makeChatProfile(13, { ...initialProfile, title: 'Epsilon' }, { actor: alice, receivedAtMs: 9_000 }),
    ];
    const probe2 = buildContext(turn2Events, params, { frozenCheckpoints: [11] });
    expect(probe2.segments.slice(0, probe1.segments.length).map(s => segmentsToXml([s]))).toEqual(
      probe1.segments.map(s => segmentsToXml([s])),
    );
    const tailXml = segmentsToXml(probe2.segments.slice(probe1.segments.length));
    expect(tailXml).toBe(
      '<event type="chat_updated" actor="Alice (@alice)" t="1970-01-01T08:00:09+08:00" from_title="Gamma" to_title="Epsilon"/>',
    );

    const warmDelta = buildContext(turn2Events, params, {
      frozenCheckpoints: [11],
      emitAfterId: 11,
      excludeSelfActions: true,
    });
    const deltaXml = segmentsToXml(warmDelta.segments);
    expect(deltaXml).not.toContain('<chat-profile');
    expect(deltaXml).toBe(tailXml);
    expect(warmDelta.hasExternalEvents).toBe(true);

    const reverted = buildContext([
      ...turn2Events,
      makeChatProfile(14, { ...initialProfile, title: 'Temp' }, { actor: alice, receivedAtMs: 10_000 }),
      makeChatProfile(15, { ...initialProfile, title: 'Epsilon' }, { actor: alice, receivedAtMs: 11_000 }),
    ], params, {
      frozenCheckpoints: [13],
      emitAfterId: 13,
    });
    expect(reverted.segments).toEqual([]);
    expect(reverted.hasExternalEvents).toBe(false);
  });

  it('keeps origin="sync" distinct from origin="live" and only marks hasExternalEvents for non-bot/non-blocked live updates', () => {
    const syncOnly = buildContext([
      makeChatProfile(1, { title: 'Synced Room' }, { origin: 'sync' }),
    ], { botUserId: 'bot1', blockedUserIds: new Set(['bad1']) });
    expect(segmentsToXml(syncOnly.segments)).toContain('<chat-profile title="Synced Room"');
    expect(syncOnly.hasExternalEvents).toBe(false);

    const syncThenLive = buildContext([
      makeChatProfile(1, { title: 'Synced Room' }, { origin: 'sync' }),
      makeChatProfile(2, { title: 'Live Renamed' }, { actor: alice, origin: 'live' }),
    ], { botUserId: 'bot1' });
    const xml = segmentsToXml(syncThenLive.segments);
    expect(xml).toContain('<chat-profile title="Synced Room"');
    expect(xml).toContain('<event type="chat_updated" actor="Alice (@alice)"');
    expect(xml).toContain('from_title="Synced Room" to_title="Live Renamed"');
    expect(syncThenLive.hasExternalEvents).toBe(true);

    const botLive = buildContext([
      makeChatProfile(1, { title: 'Bot Renamed' }, { actor: bot, origin: 'live' }),
    ], { botUserId: 'bot1' }, { passes: [createChatProfilePass({})] });
    expect(botLive.hasExternalEvents).toBe(false);
  });
});
