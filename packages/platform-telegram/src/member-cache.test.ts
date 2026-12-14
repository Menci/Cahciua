import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it, vi } from 'vitest';

import { createMemberCache } from './member-cache';
import {
  extractChannelAdminsForTesting,
  fromTeleprotoParticipantUpdateForTesting,
} from './userbot';

const ONE_HOUR_MS = 60 * 60 * 1000;

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('member-cache-test');

describe('member-cache', () => {
  it('extracts creator and admin roles with ranks from ChannelParticipant entries', () => {
    const admins = extractChannelAdminsForTesting([
      new Api.ChannelParticipantCreator({
        userId: bigInt(1),
        adminRights: new Api.ChatAdminRights({}),
        rank: '群主',
      }),
      new Api.ChannelParticipantAdmin({
        userId: bigInt(2),
        promotedBy: bigInt(1),
        date: 100,
        adminRights: new Api.ChatAdminRights({}),
        rank: '风纪委员',
      }),
      new Api.ChannelParticipantAdmin({
        userId: bigInt(3),
        promotedBy: bigInt(1),
        date: 101,
        adminRights: new Api.ChatAdminRights({}),
        rank: '',
      }),
      new Api.ChannelParticipant({
        userId: bigInt(4),
        date: 102,
        rank: '普通标签',
      }),
    ]);

    expect(admins).toEqual([
      { userId: '1', role: 'creator', rank: '群主' },
      { userId: '2', role: 'admin', rank: '风纪委员' },
      { userId: '3', role: 'admin' },
    ]);
  });

  it('converts UpdateChannelParticipant, UpdateChatParticipant, and UpdateChatParticipantRank updates', () => {
    const promoted = fromTeleprotoParticipantUpdateForTesting(new Api.UpdateChannelParticipant({
      channelId: bigInt(12345),
      date: 100,
      actorId: bigInt(1),
      userId: bigInt(2),
      newParticipant: new Api.ChannelParticipantAdmin({
        userId: bigInt(2),
        promotedBy: bigInt(1),
        date: 100,
        adminRights: new Api.ChatAdminRights({}),
        rank: 'Mod',
      }),
      qts: 1,
    }));
    expect(promoted).toEqual({
      kind: 'participant',
      chatId: '-10012345',
      userId: '2',
      role: 'admin',
      rank: 'Mod',
      removed: false,
    });

    const demotedWithTag = fromTeleprotoParticipantUpdateForTesting(new Api.UpdateChannelParticipant({
      channelId: bigInt(12345),
      date: 101,
      actorId: bigInt(1),
      userId: bigInt(2),
      newParticipant: new Api.ChannelParticipant({
        userId: bigInt(2),
        date: 101,
        rank: 'Alumni',
      }),
      qts: 2,
    }));
    expect(demotedWithTag).toEqual({
      kind: 'participant',
      chatId: '-10012345',
      userId: '2',
      rank: 'Alumni',
      removed: false,
    });

    const left = fromTeleprotoParticipantUpdateForTesting(new Api.UpdateChannelParticipant({
      channelId: bigInt(12345),
      date: 102,
      actorId: bigInt(1),
      userId: bigInt(2),
      newParticipant: new Api.ChannelParticipantLeft({ peer: new Api.PeerUser({ userId: bigInt(2) }) }),
      qts: 3,
    }));
    expect(left).toEqual({
      kind: 'participant',
      chatId: '-10012345',
      userId: '2',
      removed: true,
    });

    const basicRank = fromTeleprotoParticipantUpdateForTesting(new Api.UpdateChatParticipantRank({
      chatId: bigInt(777),
      userId: bigInt(9),
      rank: '群宠',
      version: 5,
    }));
    expect(basicRank).toEqual({
      kind: 'rank',
      chatId: '-777',
      userId: '9',
      rank: '群宠',
    });

    const basicAdmin = fromTeleprotoParticipantUpdateForTesting(new Api.UpdateChatParticipant({
      chatId: bigInt(777),
      date: 105,
      actorId: bigInt(1),
      userId: bigInt(9),
      newParticipant: new Api.ChatParticipantAdmin({
        userId: bigInt(9),
        inviterId: bigInt(1),
        date: 105,
        rank: 'Helper',
      }),
      qts: 4,
    }));
    expect(basicAdmin).toEqual({
      kind: 'participant',
      chatId: '-777',
      userId: '9',
      role: 'admin',
      rank: 'Helper',
      removed: false,
    });
  });

  it('warms supergroups, skips basic groups, refreshes lazily after 1h TTL, survives fetch errors, and prefers message fromRank', async () => {
    let clock = 10_000;
    const fetchChannelAdmins = vi.fn(async (chatId: string) => {
      if (chatId === '-1001') {
        return [
          { userId: 'u1', role: 'creator' as const, rank: 'Owner' },
          { userId: 'u2', role: 'admin' as const, rank: 'Mod' },
        ];
      }
      if (chatId === '-1002') throw new Error('CHAT_ADMIN_REQUIRED');
      return null;
    });

    const cache = createMemberCache({
      fetchChannelAdmins,
      logger,
      now: () => clock,
    });

    await cache.warmAll(['-1001', '-1002', '-555', '999']);
    expect(fetchChannelAdmins).toHaveBeenCalledTimes(2);
    expect(cache.applyToUser('-1001', { id: 'u2', firstName: 'Bob', isBot: false })).toMatchObject({
      role: 'admin',
      rank: 'Mod',
    });

    const enrichedWithFromRank = cache.applyToUser('-1001', {
      id: 'u2',
      firstName: 'Bob',
      isBot: false,
      rank: 'SuperMod',
    });
    expect(enrichedWithFromRank).toMatchObject({ role: 'admin', rank: 'SuperMod' });

    clock += ONE_HOUR_MS - 1;
    await cache.ensureFresh('-1001');
    expect(fetchChannelAdmins).toHaveBeenCalledTimes(2);

    fetchChannelAdmins.mockResolvedValueOnce([{ userId: 'u1', role: 'creator', rank: 'Owner' }]);
    clock += 1;
    await cache.ensureFresh('-1001');
    expect(fetchChannelAdmins).toHaveBeenCalledTimes(3);
    expect(cache.applyToUser('-1001', { id: 'u2', firstName: 'Bob', isBot: false })).toEqual({
      id: 'u2',
      firstName: 'Bob',
      isBot: false,
    });

    cache.applyUpdate({ kind: 'participant', chatId: '-555', userId: 'u9', role: 'admin', removed: false });
    cache.applyUpdate({ kind: 'rank', chatId: '-555', userId: 'u9', rank: '群宠' });
    expect(cache.applyToUser('-555', { id: 'u9', firstName: 'Eve', isBot: false })).toEqual({
      id: 'u9',
      firstName: 'Eve',
      isBot: false,
      role: 'admin',
      rank: '群宠',
    });
    cache.applyUpdate({ kind: 'rank', chatId: '-555', userId: 'u9' });
    expect(cache.applyToUser('-555', { id: 'u9', firstName: 'Eve', isBot: false })).toEqual({
      id: 'u9',
      firstName: 'Eve',
      isBot: false,
      role: 'admin',
    });
  });
});
