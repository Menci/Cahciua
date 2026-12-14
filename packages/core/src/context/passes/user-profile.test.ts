import type { ChatUser, ProfileAvatar, StoredChatEvent } from '@cahciua/contracts';
import { describe, expect, it, vi } from 'vitest';

import { createUserProfilePass } from './user-profile';
import { segmentsToXml } from '../format';
import { buildContext, buildContextWithImageBudget } from '../project';

const makeMsg = (
  id: number,
  messageId: string,
  text: string,
  sender: ChatUser,
  opts: { receivedAtMs?: number; isSelfSent?: boolean } = {},
): StoredChatEvent => {
  const receivedAtMs = opts.receivedAtMs ?? id * 1_000;
  return {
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
        ...(opts.isSelfSent ? { isSelfSent: true } : {}),
      },
    },
  };
};

const makeEdit = (id: number, messageId: string, text: string, sender: ChatUser): StoredChatEvent => ({
  id,
  event: {
    chatId: '-1001',
    receivedAtMs: id * 1_000,
    timestampSec: id,
    utcOffsetMin: 480,
    payload: {
      type: 'edit',
      messageId,
      sender,
      content: [{ type: 'text', text }],
      plainText: text,
      attachments: [],
    },
  },
});

describe('createUserProfilePass', () => {
  const thumb1Raw = Buffer.from('avatar-webp-1');
  const thumb2Raw = Buffer.from('avatar-webp-2');
  const avatar1: ProfileAvatar = {
    photoId: '987654321',
    thumbnailWebp: thumb1Raw.toString('base64'),
    width: 320,
    height: 320,
  };
  const avatar2: ProfileAvatar = {
    photoId: '987654999',
    thumbnailWebp: thumb2Raw.toString('base64'),
    width: 640,
    height: 640,
  };
  const avatars = new Map<string, ProfileAvatar>([
    [avatar1.photoId, avatar1],
    [avatar2.photoId, avatar2],
  ]);

  it('emits <user-profile> on first appearance with contact-name dedup, optional fields, and native thumbnail vs budget downgrade', async () => {
    const alice: ChatUser = {
      id: '123',
      displayName: 'Alice',
      username: 'alice',
      isBot: false,
      rank: '群宠',
      role: 'admin',
      avatarPhotoId: avatar1.photoId,
    };
    const bob: ChatUser = {
      id: '456',
      displayName: 'Bob',
      isBot: false,
    };
    const contactNames = new Map([
      ['123', '小爱'],
      ['456', 'Bob'],
    ]);

    const events: StoredChatEvent[] = [
      makeMsg(1, '10', 'hi', alice, { receivedAtMs: 1_700_000_000_000 }),
      makeMsg(2, '11', 'again', alice, { receivedAtMs: 1_700_000_005_000 }),
      makeMsg(3, '12', 'yo', bob, { receivedAtMs: 1_700_000_010_000 }),
    ];

    const nativeRes = buildContext(events, {
      contactNames,
      lookupAvatar: id => avatars.get(id) ?? null,
    });

    expect(nativeRes.segments).toHaveLength(5);
    const aliceProfile = nativeRes.segments[0]!;
    expect(aliceProfile.content[0]).toEqual({
      type: 'text',
      text: [
        '<user-profile uid="123" name="Alice" contact-name="小爱" username="alice" rank="群宠" role="admin" t="2023-11-15T06:13:20+08:00">',
        '<attachment type="photo" size="320x320" file-id="user-avatar:123:987654321"/>',
        '</user-profile>',
      ].join('\n'),
    });
    expect(aliceProfile.content[1]).toEqual({
      type: 'image',
      data: thumb1Raw,
      mimeType: 'image/webp',
    });

    const aliceMsgText = nativeRes.segments[1]!.content[0];
    expect(aliceMsgText?.type === 'text' ? aliceMsgText.text : '').toContain('sender="小爱 (@alice)"');

    const bobProfile = nativeRes.segments[3]!;
    expect(bobProfile.content).toEqual([{
      type: 'text',
      text: '<user-profile uid="456" name="Bob" t="2023-11-15T06:13:30+08:00"/>',
    }]);

    const describeImage = vi.fn(async () => 'A pastel cat portrait');
    const textModeRes = await buildContextWithImageBudget(events, {
      contactNames,
      lookupAvatar: id => avatars.get(id) ?? null,
    }, {
      imageBudget: { maxImagesAllowed: 0, describeImage },
    });
    expect(describeImage).toHaveBeenCalledExactlyOnceWith({
      buffer: thumb1Raw,
      caption: 'User profile avatar',
    });
    expect(textModeRes.segments[0]!.content).toEqual([{
      type: 'text',
      text: [
        '<user-profile uid="123" name="Alice" contact-name="小爱" username="alice" rank="群宠" role="admin" t="2023-11-15T06:13:20+08:00">',
        '<image type="photo" size="320x320" file-id="user-avatar:123:987654321">A pastel cat portrait</image>',
        '</user-profile>',
      ].join('\n'),
    }]);
  });

  it('emits lazy <event type="user_updated"> carrying only changed fields across name, username, rank, role, and avatar updates', async () => {
    const v1: ChatUser = {
      id: '123',
      displayName: 'Alice',
      username: 'alice',
      isBot: false,
      rank: '萌新',
      avatarPhotoId: avatar1.photoId,
    };
    const v2: ChatUser = {
      ...v1,
      displayName: 'Alicia',
      role: 'admin',
    };
    const v3: ChatUser = {
      ...v2,
      username: undefined,
      rank: '风纪委员',
      role: 'creator',
      avatarPhotoId: avatar2.photoId,
    };
    const v4: ChatUser = {
      id: '123',
      displayName: 'Alicia',
      isBot: false,
    };

    const events: StoredChatEvent[] = [
      makeMsg(1, '1', 'm1', v1),
      makeMsg(2, '2', 'm2 unchanged', v1),
      // Only message events advance seenUsers; this edit leaves v1 -> v2 pending until event 4.
      makeEdit(3, '2', 'm2 edited', v2),
      makeMsg(4, '3', 'm3 name+role', v2),
      makeMsg(5, '4', 'm4 username+rank+role+avatar', v3),
      makeMsg(6, '5', 'm5 cleared rank+role+avatar', v4),
    ];

    const res = await buildContextWithImageBudget(events, {
      lookupAvatar: id => avatars.get(id) ?? null,
    }, {
      imageBudget: {
        maxImagesAllowed: 0,
        describeImage: async ({ buffer }) =>
          buffer.equals(thumb2Raw) ? 'Golden sunset landscape' : 'First avatar',
      },
    });
    const xml = segmentsToXml(res.segments);

    expect(xml.match(/<user-profile /g)).toHaveLength(1);
    expect(xml).toContain(
      '<event type="user_updated" uid="123" t="1970-01-01T08:00:04+08:00" from_name="Alice" to_name="Alicia" to_role="admin"/>',
    );
    expect(xml).toContain([
      '<event type="user_updated" uid="123" t="1970-01-01T08:00:05+08:00" from_username="alice" from_rank="萌新" to_rank="风纪委员" from_role="admin" to_role="creator">',
      '<image type="photo" size="640x640" file-id="user-avatar:123:987654999">Golden sunset landscape</image>',
      '</event>',
    ].join('\n'));
    expect(xml).toContain(
      '<event type="user_updated" uid="123" t="1970-01-01T08:00:06+08:00" from_rank="风纪委员" from_role="creator" avatar="removed"/>',
    );
  });

  it('skips bot and blocked users, resets per compaction window, and keeps frozenCheckpoints prefixes byte-immutable', () => {
    const bot: ChatUser = { id: 'bot1', displayName: 'Cahciua', isBot: true, avatarPhotoId: avatar1.photoId };
    const blocked: ChatUser = { id: 'bad1', displayName: 'Spammer', isBot: false, avatarPhotoId: avatar1.photoId };
    const aliceV1: ChatUser = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false, avatarPhotoId: avatar1.photoId };
    const aliceV2: ChatUser = { ...aliceV1, rank: 'VIP' };
    const bob: ChatUser = { id: 'u2', displayName: 'Bob', isBot: false };

    const params = {
      botUserId: 'bot1',
      blockedUserIds: new Set(['bad1']),
      lookupAvatar: (id: string) => avatars.get(id) ?? null,
    };

    const turn1Events = [
      makeMsg(1, '1', 'bot msg', bot, { isSelfSent: true }),
      makeMsg(2, '2', 'spam', blocked),
      makeMsg(3, '3', 'hello', aliceV1),
    ];
    const probe1 = buildContext(turn1Events, params, { frozenCheckpoints: [] });
    const xml1 = segmentsToXml(probe1.segments);
    expect(xml1).not.toContain('uid="bot1"');
    expect(xml1).not.toContain('uid="bad1"');
    expect(xml1.match(/<user-profile uid="u1"/g)).toHaveLength(1);

    const turn2Events = [
      ...turn1Events,
      makeMsg(4, '4', 'promoted', aliceV2),
      makeMsg(5, '5', 'newcomer', bob),
    ];
    const probe2 = buildContext(turn2Events, params, { frozenCheckpoints: [3] });
    expect(probe2.segments.slice(0, probe1.segments.length).map(s => segmentsToXml([s]))).toEqual(
      probe1.segments.map(s => segmentsToXml([s])),
    );
    const tailXml = segmentsToXml(probe2.segments.slice(probe1.segments.length));
    expect(tailXml).toContain('<event type="user_updated" uid="u1"');
    expect(tailXml).toContain('to_rank="VIP"');
    expect(tailXml).toContain('<user-profile uid="u2" name="Bob"');

    const warmDelta = buildContext(turn2Events, params, {
      frozenCheckpoints: [3],
      emitAfterId: 3,
      excludeSelfActions: true,
    });
    const deltaXml = segmentsToXml(warmDelta.segments);
    expect(deltaXml).not.toContain('<user-profile uid="u1"');
    expect(deltaXml).toContain('<event type="user_updated" uid="u1"');
    expect(deltaXml).toContain('<user-profile uid="u2" name="Bob"');

    const postCompact = buildContext(turn2Events, { ...params, compactCursorMs: 4_000 }, {
      frozenCheckpoints: [],
      passes: [createUserProfilePass(params)],
    });
    const postCompactXml = segmentsToXml(postCompact.segments);
    expect(postCompactXml).toContain('<user-profile uid="u1" name="Alice" username="alice" rank="VIP"');
    expect(postCompactXml).not.toContain('<event type="user_updated"');
  });
});
