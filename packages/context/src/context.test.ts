import { flattenPromptEnvelope } from '@cahciua/contracts';
import type {
  ChatEventPayload,
  ChatUser,
  CustomEmojiAsset,
  ImageMeta,
  ProfileAvatar,
  StoredChatEvent,
} from '@cahciua/contracts';
import { describe, expect, it } from 'vitest';

import { applyContentImageBudget, applyPromptMediaBudget, computeDowngradeCount } from './media-budget';
import { renderTimelinePrompt } from './render';
import { reduceChatEvents } from './timeline';
import {
  estimateChatEventsTokens,
  estimateSubagentEventsTokens,
  estimateTextTokens,
  measureChatEventTokenCosts,
} from './token-estimate';
import { renderVisualXml } from './visual';
import { renderXmlParts } from './xml';

const alice: ChatUser = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false, avatarPhotoId: 'av-1' };
const bob: ChatUser = { id: 'u2', displayName: 'Bob', username: 'bob', isBot: false };

const makeEvent = (id: number, payload: ChatEventPayload, ts = 1_700_000_000 + id): StoredChatEvent => ({
  id,
  event: {
    chatId: '-1001',
    receivedAtMs: ts * 1000,
    timestampSec: ts,
    utcOffsetMin: 480,
    payload,
  },
});

const b64 = (s: string): string => Buffer.from(s).toString('base64');

describe('L3 context engine', () => {
  it('renders compositional visual tags with inline images and downgrades oldest images cleanly while preserving outer facts', async () => {
    const avatars = new Map<string, ProfileAvatar>([
      ['av-1', { photoId: 'av-1', thumbnailWebp: b64('alice-av'), width: 320, height: 320 }],
    ]);
    const customEmojis = new Map<string, CustomEmojiAsset>([
      ['ce-1', {
        customEmojiId: 'ce-1',
        status: 'ready',
        thumbnailWebp: b64('ce-strip'),
        width: 100,
        height: 100,
        pack: 'BlobCats',
        durationSec: 1.2,
        frameTimestamps: [0, 0.4, 0.8, 1.2],
      }],
      ['ce-err', {
        customEmojiId: 'ce-err',
        status: 'error',
        pack: 'GonePack',
        error: 'sticker not found',
      }],
    ]);

    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: '101',
        sender: alice,
        plainText: '太强了',
        content: [
          { type: 'text', text: '太强了 ' },
          { type: 'custom_emoji', id: 'ce-1', pack: 'BlobCats', fallback: '🔥' },
          { type: 'text', text: ' ' },
          { type: 'custom_emoji', id: 'ce-err', pack: 'GonePack', fallback: '👻' },
        ],
        attachments: [
          {
            type: 'sticker',
            width: 512,
            height: 512,
            duration: 2.4,
            stickerSetName: 'CatMeme',
            emoji: '👏',
            thumbnailHash: 'sticker-strip-hash',
            frameTimestamps: [0, 0.6, 1.2, 1.8, 2.4],
          },
          {
            type: 'document',
            fileName: 'report.pdf',
            mimeType: 'application/pdf',
          },
        ],
      }),
      makeEvent(2, {
        type: 'reaction',
        messageId: '101',
        added: [
          { reaction: { kind: 'emoji', emoji: '👍' }, actor: bob },
          { reaction: { kind: 'custom_emoji', customEmoji: { id: 'ce-1', pack: 'BlobCats', fallback: '🔥' } }, actor: alice },
        ],
        removed: [],
      }),
    ];

    const timeline = reduceChatEvents(events, {
      botUserId: 'bot',
      initialChatProfile: {
        title: 'Dev',
        avatarPhotoId: 'missing-chat-av',
        pinnedMessage: { messageId: '42', sender: bob, plainText: '' },
      },
      lookupAvatar: id => avatars.get(id) ?? null,
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });

    const mediaBlobs = new Map<string, Buffer>([
      ['sticker-strip-hash', Buffer.from('sticker-strip')],
    ]);

    const envelope = renderTimelinePrompt(timeline, {
      chatId: '-1001',
      lookupCustomEmoji: id => customEmojis.get(id) ?? null,
      lookupMediaBlob: hash => mediaBlobs.get(hash) ?? null,
    });

    // Verify all images are inline inside their semantic containers and carry typed ImageMeta
    const rawParts = flattenPromptEnvelope(envelope);
    const seenMetas: Array<ImageMeta | undefined> = [];
    for (const p of rawParts) {
      if (p.kind === 'image') seenMetas.push(p.meta);
    }
    // 4 images: alice avatar, body ce-1, sticker strip, reaction ce-1
    expect(seenMetas).toHaveLength(4);
    expect(seenMetas[0]).toMatchObject({ kind: 'avatar' });
    expect(seenMetas[1]).toMatchObject({ kind: 'custom_emoji', pack: 'BlobCats', emoji: '🔥' });
    expect(seenMetas[2]).toMatchObject({ kind: 'sticker', pack: 'CatMeme', emoji: '👏' });

    // Downgrade all 4 images (maxImagesAllowed: 0) and inspect resulting XML text
    const downgraded = await applyPromptMediaBudget(envelope, {
      maxImagesAllowed: 0,
      strategy: 'exact',
      describeImage: async ({ meta }) => `DESC:${meta?.kind ?? 'none'}`,
    });
    const fullText = flattenPromptEnvelope(downgraded)
      .map(p => (p.kind === 'text' ? p.text : '[UNEXPECTED_IMG]'))
      .join('\n');

    // Chat profile: missing avatar explicit error + non-text pinned message explicit notice
    expect(fullText).toContain('<chat-profile title="Dev">');
    expect(fullText).toContain('<avatar><image file-id="chat-avatar:-1001:missing-chat-av">[avatar unavailable]</image></avatar>');
    expect(fullText).toContain('<pinned-message id="42" sender="Bob (@bob)">[non-text message]</pinned-message>');

    // User profile: downgraded avatar preserves <avatar><image ...>
    expect(fullText).toContain('<user-profile uid="u1" name="Alice" username="alice"');
    expect(fullText).toContain('<avatar><image file-id="user-avatar:u1:av-1" size="320x320">DESC:avatar</image></avatar>');

    // Inline custom emojis: ready downgraded + error explicit message (never bare empty tag!)
    expect(fullText).toContain('太强了 <custom-emoji pack="BlobCats" emoji="🔥"><image file-id="custom-emoji:ce-1" size="100x100" duration="1.2s" frames="0.0s, 0.4s, 0.8s, 1.2s">DESC:custom_emoji</image></custom-emoji> <custom-emoji pack="GonePack" emoji="👻"><image file-id="custom-emoji:ce-err">[image unavailable: sticker not found]</image></custom-emoji>');

    // Animated sticker: pack, emoji, duration, frames preserved around alt text
    expect(fullText).toContain('<sticker pack="CatMeme" emoji="👏"><image file-id="101:0" size="512x512" duration="2.4s" frames="0.0s, 0.6s, 1.2s, 1.8s, 2.4s">DESC:sticker</image></sticker>');

    // Opaque attachment preserved cleanly
    expect(fullText).toContain('<attachment type="document" name="report.pdf" mime="application/pdf" file-id="101:1"/>');

    // Reactions unified inside element body
    expect(fullText).toContain('<reaction from="Bob (@bob)">👍</reaction>');
    expect(fullText).toContain('<reaction from="Alice (@alice)"><custom-emoji pack="BlobCats" emoji="🔥"><image file-id="custom-emoji:ce-1" size="100x100" duration="1.2s" frames="0.0s, 0.4s, 0.8s, 1.2s">DESC:custom_emoji</image></custom-emoji></reaction>');
  });

  it('enforces forward-only causal reduction across frozen checkpoints and explicit reply/pin fallbacks', () => {
    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: 'm1',
        sender: alice,
        plainText: 'original',
        content: [{ type: 'text', text: 'original' }],
        attachments: [],
      }),
      // Same unfrozen bucket (checkpoint is at 2): folds into m1
      makeEvent(2, {
        type: 'edit',
        messageId: 'm1',
        sender: alice,
        plainText: 'edited before cp',
        content: [{ type: 'text', text: 'edited before cp' }],
        attachments: [],
      }),
      // After checkpoint 2: emits <message-edited> delta without mutating bucket 0
      makeEvent(3, {
        type: 'edit',
        messageId: 'm1',
        sender: alice,
        plainText: 'edited after cp',
        content: [{ type: 'text', text: 'edited after cp' }],
        attachments: [],
      }),
      // Reply to unknown pre-history message + external reply without quote
      makeEvent(4, {
        type: 'message',
        messageId: 'm2',
        sender: bob,
        plainText: 'what?',
        content: [{ type: 'text', text: 'what?' }],
        attachments: [],
        replyToMessageId: 'm0',
      }),
      // Pin m1 (already seen earlier in window -> self-closing <pinned-message id="m1"/>)
      makeEvent(5, {
        type: 'chat_profile',
        origin: 'live',
        actor: alice,
        profile: { title: 'Dev2', pinnedMessage: { messageId: 'm1', sender: alice, plainText: 'edited after cp' } },
      }),
    ];

    const full = reduceChatEvents(events, {
      botUserId: 'bot',
      frozenCheckpoints: [2],
      initialChatProfile: { title: 'Dev' },
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });

    const env = renderTimelinePrompt(full, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
    });
    expect(env.stableGroups).toHaveLength(2);

    const g0 = env.stableGroups[0]!.map(p => (p.kind === 'text' ? p.text : '')).join('');
    const g1 = env.stableGroups[1]!.map(p => (p.kind === 'text' ? p.text : '')).join('');

    expect(g0).toContain('edited before cp');
    expect(g0).not.toContain('edited after cp');
    expect(g1).toContain('<message-edited id="m1"');
    expect(g1).toContain('edited after cp');
    expect(g1).toContain('<in-reply-to id="m0">[original message not found in history]</in-reply-to>');
    expect(g1).toContain('<chat-updated actor="Alice (@alice)"');
    expect(g1).toContain('from-title="Dev" to-title="Dev2"');
    expect(g1).toContain('<pinned-message id="m1"/>');

    // Replies targeting the bot's own message (both in-window and pre-window snapshot) carry myself="true"
    const bot: ChatUser = { id: 'bot', displayName: 'Cahciua', username: 'cahciua_bot', isBot: true };
    const replySelfEvents: StoredChatEvent[] = [
      makeEvent(10, {
        type: 'message',
        messageId: 'b1',
        sender: bot,
        isSelfSent: true,
        plainText: 'bot line',
        content: [{ type: 'text', text: 'bot line' }],
        attachments: [],
      }),
      makeEvent(11, {
        type: 'message',
        messageId: 'u1',
        sender: alice,
        plainText: 'reply in window',
        content: [{ type: 'text', text: 'reply in window' }],
        attachments: [],
        replyToMessageId: 'b1',
      }),
      makeEvent(12, {
        type: 'message',
        messageId: 'u2',
        sender: bob,
        plainText: 'reply from snapshot',
        content: [{ type: 'text', text: 'reply from snapshot' }],
        attachments: [],
        replyToMessageId: 'b0',
      }),
    ];
    const replySelfTl = reduceChatEvents(replySelfEvents, {
      botUserId: 'bot',
      lookupMessageSnapshot: msgId => (msgId === 'b0'
        ? { sender: bot, plainText: 'older bot line', content: [{ type: 'text', text: 'older bot line' }] }
        : undefined),
      lookupMessageLinkPreviews: () => undefined,
    });
    const replySelfText = flattenPromptEnvelope(
      renderTimelinePrompt(replySelfTl, {
        chatId: '-1001',
        lookupCustomEmoji: () => null,
        lookupMediaBlob: () => null,
      }),
    ).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(replySelfText).toContain('<in-reply-to id="b1" sender="Cahciua (@cahciua_bot)" myself="true">bot line</in-reply-to>');
    expect(replySelfText).toContain('<in-reply-to id="b0" sender="Cahciua (@cahciua_bot)" myself="true">older bot line</in-reply-to>');

    // Incremental slice after checkpoint 2 matches g1 identically
    const sliced = reduceChatEvents(events, {
      botUserId: 'bot',
      frozenCheckpoints: [2],
      slice: { afterEventId: 2 },
      initialChatProfile: { title: 'Dev' },
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const slicedEnv = renderTimelinePrompt(sliced, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
    });
    const slicedText = flattenPromptEnvelope(slicedEnv).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(slicedText).toBe(g1);
  });

  it('computes exact, headroom, and batch downgrade counts and renders read_image visual XML uniformly', () => {
    expect(computeDowngradeCount(10, 10, 'exact')).toBe(0);
    expect(computeDowngradeCount(12, 10, 'exact')).toBe(2);
    expect(computeDowngradeCount(12, 0, 'headroom')).toBe(12);
    expect(computeDowngradeCount(25, 20, 'headroom')).toBe(10); // keep floor(20*0.75)=15 -> downgrade 10
    expect(computeDowngradeCount(21, 20, 'batch')).toBe(6); // stride=6 -> stays 6 for 21..26
    expect(computeDowngradeCount(26, 20, 'batch')).toBe(6);
    expect(computeDowngradeCount(27, 20, 'batch')).toBe(12);

    const readImgParts = renderXmlParts(renderVisualXml({
      ref: { path: '/root/a.png', size: '800x600', detail: 'high' },
      status: 'image',
      data: Buffer.from('img'),
      mimeType: 'image/webp',
      meta: { kind: 'photo' },
    }));
    expect(readImgParts).toHaveLength(3);
    expect(readImgParts[0]).toEqual({ kind: 'text', text: '<image path="/root/a.png" size="800x600" detail="high">' });
    expect(readImgParts[1]).toMatchObject({ kind: 'image', detail: 'high', meta: { kind: 'photo' } });
    expect(readImgParts[2]).toEqual({ kind: 'text', text: '</image>' });
  });

  it('renders chat memory in initial chat-profile and user memory initial/updated/cleared transitions without spurious removals', () => {
    const userMems = new Map<number, string>([
      [1, '[2026-12-01] Writes Rust & TypeScript <3'],
      [2, '[2026-12-01] Writes Rust & TypeScript <3\n[2026-12-16] Flying to Tokyo'],
      [3, ''],
    ]);
    const events: StoredChatEvent[] = [
      // Alice appears with rev 1
      makeEvent(1, {
        type: 'message',
        messageId: 'm1',
        sender: { ...alice, tag: 'VIP', memoryRevisionId: 1 },
        plainText: 'first',
        content: [{ type: 'text', text: 'first' }],
        attachments: [],
      }),
      // Bob appears with no memory
      makeEvent(2, {
        type: 'message',
        messageId: 'm2',
        sender: bob,
        plainText: 'bob 1',
        content: [{ type: 'text', text: 'bob 1' }],
        attachments: [],
      }),
      // Alice appears with updated rev 2 -> <user-updated><memory ...>
      makeEvent(3, {
        type: 'message',
        messageId: 'm3',
        sender: { ...alice, tag: 'MVP', memoryRevisionId: 2 },
        plainText: 'second',
        content: [{ type: 'text', text: 'second' }],
        attachments: [],
      }),
      // Alice appears with cleared rev 3 -> <user-updated><memory removed="true"/>
      makeEvent(4, {
        type: 'message',
        messageId: 'm4',
        sender: { ...alice, tag: 'MVP', memoryRevisionId: 3 },
        plainText: 'third',
        content: [{ type: 'text', text: 'third' }],
        attachments: [],
      }),
      // Bob had no memory before and now carries cleared rev 3 (written then cleared elsewhere) -> NO spurious update
      makeEvent(5, {
        type: 'message',
        messageId: 'm5',
        sender: { ...bob, memoryRevisionId: 3 },
        plainText: 'bob 2',
        content: [{ type: 'text', text: 'bob 2' }],
        attachments: [],
      }),
    ];

    const timeline = reduceChatEvents(events, {
      botUserId: 'bot',
      initialChatMemory: '[2026-12-10] Weekly standup on Monday',
      lookupUserMemory: id => userMems.get(id) ?? null,
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });

    const prompt = renderTimelinePrompt(timeline, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
      memoryLimits: { maxUserChars: 1500, maxChatChars: 6000 },
    });
    const text = flattenPromptEnvelope(prompt).map(p => (p.kind === 'text' ? p.text : '')).join('');

    expect(text).toContain('<chat-profile>\n<memory chars="37" max-chars="6000">\n[2026-12-10] Weekly standup on Monday\n</memory>\n</chat-profile>');
    expect(text).toContain('<user-profile uid="u1" name="Alice" username="alice" tag="VIP"');
    expect(text).toContain('<memory chars="40" max-chars="1500">\n[2026-12-01] Writes Rust &amp; TypeScript &lt;3\n</memory>');
    expect(text).toContain('<user-updated uid="u1"');
    expect(text).toContain('from-tag="VIP" to-tag="MVP"');
    expect(text).toContain('[2026-12-16] Flying to Tokyo');
    expect(text).toContain('<memory removed="true"/>');
    expect(text).not.toContain('<user-updated uid="u2"');
  });

  it('renders pack-id on stickers/custom emojis, window-start <sticker-packs> with group pack first, and <sticker-pack-updated> events', () => {
    const alice = { id: 'u1', displayName: 'Alice', isBot: false };
    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: 'm1',
        sender: alice,
        plainText: 'hi',
        content: [
          { type: 'custom_emoji', id: 'ce1', pack: 'EmojiPack', packId: 'emoji_pack', fallback: '😀' },
        ],
        attachments: [{
          type: 'sticker',
          stickerSetName: 'Cat Pack',
          stickerSetShortName: 'cat_pack',
          emoji: '🐱',
          width: 512,
          height: 512,
          thumbnailHash: 'cat-pack-sticker-hash',
        }],
      }),
      makeEvent(2, {
        type: 'sticker_pack_updated',
        packId: 'cat_pack',
        title: 'Cat Pack v2',
        stickerCount: 28,
        animatedCount: 2,
        pageCount: 2,
        summary: 'Updated cute cat drawings.',
        changes: 'added 2 stickers, renamed',
        group: true,
      }),
      makeEvent(3, {
        type: 'sticker_pack_updated',
        packId: 'old_pack',
        title: 'Old Pack',
        changes: 'pack deleted or no longer available',
        deleted: true,
      }),
      makeEvent(4, {
        type: 'sticker_pack_updated',
        packId: 'unfav_pack',
        title: 'Unfav Pack',
        changes: 'removed from favorites',
        removed: true,
      }),
    ];

    const timeline = reduceChatEvents(events, {
      botUserId: 'bot',
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const prompt = renderTimelinePrompt(timeline, {
      chatId: '-1001',
      lookupCustomEmoji: () => ({
        customEmojiId: 'ce1',
        status: 'ready',
        thumbnailWebp: Buffer.from('ce').toString('base64'),
        width: 96,
        height: 96,
        pack: 'EmojiPack',
        packId: 'emoji_pack',
      }),
      lookupMediaBlob: hash => (hash === 'cat-pack-sticker-hash' ? Buffer.from('webp') : null),
      stickerPacks: {
        groupPack: {
          packId: 'grp_pack',
          title: 'Group Pack',
          stickerCount: 20,
          animatedCount: 0,
          pageCount: 1,
          summary: 'Group inside jokes.',
        },
        favorites: {
          packs: [
            {
              packId: 'cat_pack',
              title: 'Cat Pack',
              stickerCount: 26,
              animatedCount: 0,
              pageCount: 1,
              summary: 'Cute cats.',
            },
          ],
          total: 5,
          skipped: 0,
          shown: 1,
          omitted: 4,
        },
      },
    });
    const text = flattenPromptEnvelope(prompt).map(p => (p.kind === 'text' ? p.text : '[IMG]')).join('');

    expect(text).toContain('<sticker-packs total="5" skipped="0" shown="1" omitted="4">');
    expect(text.indexOf('id="grp_pack"')).toBeLessThan(text.indexOf('id="cat_pack"'));
    expect(text).toContain('<pack id="grp_pack" title="Group Pack" stickers="20" animated="0" pages="1" group="true">Group inside jokes.</pack>');
    expect(text).toContain('<sticker pack="Cat Pack" pack-id="cat_pack" emoji="🐱">');
    expect(text).toContain('<custom-emoji pack="EmojiPack" pack-id="emoji_pack" emoji="😀">');
    expect(text).toContain('<sticker-pack-updated id="cat_pack" title="Cat Pack v2" stickers="28" animated="2" pages="2" changes="added 2 stickers, renamed" group="true"');
    expect(text).toContain('Updated cute cat drawings.');
    expect(text).toContain('<sticker-pack-updated id="old_pack" title="Old Pack" changes="pack deleted or no longer available" deleted="true"');
    expect(text).toContain('<sticker-pack-updated id="unfav_pack" title="Unfav Pack" changes="removed from favorites" removed="true"');
  });

  it('renders ChatUser.contactName on profiles, sender labels, and user-updated diffs without external maps', () => {
    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: 'c1',
        sender: { id: 'u1', displayName: 'Public Alice', contactName: 'Alias A', username: 'alice', isBot: false },
        plainText: 'hello',
        content: [{ type: 'text', text: 'hello' }],
        attachments: [],
      }),
      makeEvent(2, {
        type: 'message',
        messageId: 'c2',
        sender: { id: 'u1', displayName: 'Public Alice', contactName: 'Alias B', username: 'alice', isBot: false },
        plainText: 'again',
        content: [{ type: 'text', text: 'again' }],
        attachments: [],
      }),
    ];
    const timeline = reduceChatEvents(events, {
      botUserId: 'bot',
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const prompt = renderTimelinePrompt(timeline, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
    });
    const text = flattenPromptEnvelope(prompt).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(text).toContain('<user-profile uid="u1" name="Public Alice" contact-name="Alias A" username="alice"');
    expect(text).toContain('<message id="c1" sender="Alias A (@alice)"');
    expect(text).toContain('<user-updated uid="u1"');
    expect(text).toContain('from-contact-name="Alias A" to-contact-name="Alias B"');
    expect(text).toContain('<message id="c2" sender="Alias B (@alice)"');
  });

  it('suppresses message_enrich for blocked/deleted messages, preserves utcOffsetMin on initial pinned messages, and preserves quotes in downgraded alt text', async () => {
    const blockedMsg = makeEvent(1, {
      type: 'message',
      messageId: 'b1',
      sender: { id: 'bad-user', displayName: 'Spammer', isBot: false },
      plainText: 'https://spam.example',
      content: [{ type: 'text', text: 'https://spam.example' }],
      attachments: [],
    });
    const deletedMsg = makeEvent(2, {
      type: 'message',
      messageId: 'd1',
      sender: { id: 'u1', displayName: 'Alice', isBot: false },
      plainText: 'https://gone.example',
      content: [{ type: 'text', text: 'https://gone.example' }],
      attachments: [],
    });
    const delEvent = makeEvent(3, { type: 'delete', messageIds: ['d1'] });
    const enrichBlocked = makeEvent(4, {
      type: 'message_enrich',
      messageId: 'b1',
      linkPreviews: [{ url: 'https://spam.example', title: 'Leaked Spam Title' }],
    });
    const enrichDeleted = makeEvent(5, {
      type: 'message_enrich',
      messageId: 'd1',
      linkPreviews: [{ url: 'https://gone.example', title: 'Leaked Deleted Title' }],
    });
    const enrichPreWindowBlocked = makeEvent(6, {
      type: 'message_enrich',
      messageId: 'old-blocked',
      linkPreviews: [{ url: 'https://old.example', title: 'Leaked Archived Title' }],
    });

    const timeline = reduceChatEvents(
      [blockedMsg, deletedMsg, delEvent, enrichBlocked, enrichDeleted, enrichPreWindowBlocked],
      {
        botUserId: 'bot',
        blockedUserIds: new Set(['bad-user']),
        frozenCheckpoints: [3],
        initialChatProfile: {
          title: 'Dev',
          pinnedMessage: { messageId: '10', plainText: 'Pinned note', timestampSec: 1_700_000_000 },
        },
        lookupMessageSnapshot: id => (id === 'old-blocked'
          ? { messageId: id, sender: { id: 'bad-user', displayName: 'Spammer', isBot: false }, plainText: '', content: [] }
          : undefined),
        lookupMessageLinkPreviews: () => undefined,
      },
    );

    const prompt = renderTimelinePrompt(timeline, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
    });
    const text = flattenPromptEnvelope(prompt).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(text).not.toContain('Leaked Spam Title');
    expect(text).not.toContain('Leaked Deleted Title');
    expect(text).not.toContain('Leaked Archived Title');
    expect(text).toContain('t="2023-11-15T06:13:20+08:00"');

    const budgeted = await applyContentImageBudget(
      [{ kind: 'image', data: Buffer.from('x'), mimeType: 'image/webp' }],
      { maxImagesAllowed: 0, strategy: 'exact', describeImage: async () => 'Sign reads "Hello" & <ok>' },
    );
    expect(budgeted).toEqual([{ kind: 'text', text: 'Sign reads "Hello" &amp; &lt;ok&gt;' }]);
  });

  it('estimates text, chat, and subagent tokens with avatar/emoji dedup, image caps, and self-exclusion', () => {
    expect(estimateTextTokens('')).toBe(0);
    expect(estimateTextTokens('hello world')).toBe(4);
    expect(estimateTextTokens('你好世界测试')).toBe(5);

    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: '1',
        sender: alice, // avatarPhotoId: 'av-1'
        content: [{ type: 'custom_emoji', id: 'ce-1', fallback: '😀' }],
        plainText: 'hello',
        attachments: [{ type: 'photo', thumbnailHash: 'h1' }],
      }),
      makeEvent(2, {
        type: 'message',
        messageId: '2',
        sender: alice, // duplicate avatar — no second image charge
        content: [{ type: 'custom_emoji', id: 'ce-1', fallback: '😀' }], // duplicate emoji
        plainText: 'again',
        attachments: [{ type: 'photo', thumbnailHash: 'h2' }],
      }),
      makeEvent(3, {
        type: 'message',
        messageId: '3',
        sender: { id: 'bad', displayName: 'Bad', isBot: false },
        content: [{ type: 'text', text: 'spam' }],
        plainText: 'spam',
        attachments: [],
      }),
      makeEvent(4, {
        type: 'tool_call',
        callId: 'tc-1',
        name: 'bash',
        args: '{"command":"ls"}',
        result: [{ type: 'text', text: 'ok' }, { type: 'image', thumbnailHash: 'h3' }],
      }),
    ];

    const unlimited = measureChatEventTokenCosts(events, { blockedUserIds: new Set(['bad']) });
    expect(unlimited.perEvent[2]).toBe(0);
    expect(unlimited.perEvent[0]!).toBeGreaterThan(unlimited.perEvent[1]!); // first msg pays avatar + emoji + photo; second only photo
    expect(unlimited.total).toBe(unlimited.perEvent.reduce((a, b) => a + b, 0));

    const capped = estimateChatEventsTokens(events, {
      blockedUserIds: new Set(['bad']),
      maxImagesAllowed: 1,
      existingImageCount: 1,
    });
    expect(capped).toBeLessThan(unlimited.total);

    const deltaOnly = measureChatEventTokenCosts(events, {
      blockedUserIds: new Set(['bad']),
      excludeSelfGenerated: true,
    });
    expect(deltaOnly.perEvent[3]).toBe(0);

    const subagentToks = estimateSubagentEventsTokens([
      {
        id: 1,
        chatId: '-1001',
        subagentRowId: 1,
        agentPath: '/root/worker',
        payload: { type: 'agent_message', fromAgentPath: '/root', messageType: 'task', content: 'check logs' },
        createdAt: 1,
      },
      {
        id: 2,
        chatId: '-1001',
        subagentRowId: 1,
        agentPath: '/root/worker',
        payload: { type: 'tool_call', callId: 'c1', name: 'bash', args: '{}', result: [{ type: 'image', thumbnailHash: 'h1' }] },
        createdAt: 2,
      },
    ]);
    expect(subagentToks).toBeGreaterThan(320);
  });

  it('tracks the bot\'s own profile and emits <user-updated myself="true"> even on excludeSelfGenerated delta slices', () => {
    const botV1: ChatUser = {
      id: 'bot',
      displayName: 'Cahciua',
      username: 'cahciua_bot',
      tag: 'Old Tag',
      role: 'admin',
      isBot: true,
    };
    const botV2: ChatUser = { ...botV1, tag: 'New Tag' };
    const alice: ChatUser = { id: 'u1', displayName: 'Alice', isBot: false };

    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: 'b1',
        sender: botV1,
        isSelfSent: true,
        plainText: 'first reply',
        content: [{ type: 'text', text: 'first reply' }],
        attachments: [],
      }),
      makeEvent(2, {
        type: 'message',
        messageId: 'u1',
        sender: alice,
        plainText: 'changed your tag',
        content: [{ type: 'text', text: 'changed your tag' }],
        attachments: [],
      }),
      makeEvent(3, {
        type: 'message',
        messageId: 'b2',
        sender: botV2,
        isSelfSent: true,
        plainText: 'second reply',
        content: [{ type: 'text', text: 'second reply' }],
        attachments: [],
      }),
    ];

    const fullTl = reduceChatEvents(events, {
      botUserId: 'bot',
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const fullText = flattenPromptEnvelope(renderTimelinePrompt(fullTl, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
    })).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(fullText).toContain('<user-profile uid="bot" myself="true" name="Cahciua" username="cahciua_bot" tag="Old Tag" role="admin"');
    expect(fullText).toContain('<user-updated uid="bot" myself="true"');
    expect(fullText).toContain('from-tag="Old Tag" to-tag="New Tag"');

    // Incremental delta turn hides the self-sent <message> but still surfaces <user-updated myself="true">.
    const deltaTl = reduceChatEvents(events, {
      botUserId: 'bot',
      frozenCheckpoints: [2],
      slice: { afterEventId: 2, excludeSelfGenerated: true },
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const deltaText = flattenPromptEnvelope(renderTimelinePrompt(deltaTl, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: () => null,
    })).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(deltaText).toContain('<user-updated uid="bot" myself="true"');
    expect(deltaText).toContain('from-tag="Old Tag" to-tag="New Tag"');
    expect(deltaText).not.toContain('second reply');
  });

  it('renders rich-message inline attachments in place with identical visual tags, supports budget downgrade, and summarizes replies cleanly', async () => {
    const events: StoredChatEvent[] = [
      makeEvent(1, {
        type: 'message',
        messageId: '285303',
        sender: bob,
        plainText: 'teleproto冒烟测试\n\n图片X\n\n图片2',
        content: [
          { type: 'text', text: 'teleproto冒烟测试\n\n' },
          { type: 'attachment', index: 0, caption: [{ type: 'text', text: '图片X' }] },
          { type: 'text', text: '\n\n图片2\n\n' },
          { type: 'attachment', index: 1 },
          { type: 'text', text: '\n\n' },
          { type: 'attachment', index: 2 },
        ],
        attachments: [
          { type: 'photo', width: 800, height: 600, thumbnailHash: 'h-img-0' },
          { type: 'photo', width: 640, height: 480, thumbnailHash: 'h-img-1' },
          { type: 'video', width: 1280, height: 720, duration: 10, fileName: 'demo.mp4', mimeType: 'video/mp4' },
        ],
      }),
      makeEvent(2, {
        type: 'message',
        messageId: '285304',
        sender: alice,
        replyToMessageId: '285303',
        plainText: '看到了',
        content: [{ type: 'text', text: '看到了' }],
        attachments: [],
      }),
    ];

    const tl = reduceChatEvents(events, {
      botUserId: 'bot',
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const blobs = new Map<string, Buffer>([
      ['h-img-0', Buffer.from('webp-0')],
      ['h-img-1', Buffer.from('webp-1')],
    ]);

    const envelope = renderTimelinePrompt(tl, {
      chatId: '-1001',
      lookupCustomEmoji: () => null,
      lookupMediaBlob: hash => blobs.get(hash) ?? null,
    });
    // Only 2 inline images (no duplicated trailing attachments, no image bytes inside <in-reply-to>).
    const imageParts = flattenPromptEnvelope(envelope).filter(p => p.kind === 'image');
    expect(imageParts).toHaveLength(2);

    const downgraded = await applyPromptMediaBudget(envelope, {
      maxImagesAllowed: 0,
      strategy: 'exact',
      describeImage: async ({ buffer }) => `DESC:${buffer.toString('utf8')}`,
    });
    const rendered = flattenPromptEnvelope(downgraded)
      .map(p => (p.kind === 'text' ? p.text : '[IMG]'))
      .join('\n');

    expect(rendered).toContain(
      'teleproto冒烟测试\n\n<image file-id="285303:0" size="800x600">DESC:webp-0</image>\n<footer>图片X</footer>\n\n图片2\n\n<image file-id="285303:1" size="640x480">DESC:webp-1</image>\n\n<attachment type="video" name="demo.mp4" mime="video/mp4" size="1280x720" duration="10s" file-id="285303:2"/>',
    );
    // Each file-id appears exactly once (rendered inline, not duplicated after the body).
    expect(rendered.match(/file-id="285303:0"/g)).toHaveLength(1);
    expect(rendered.match(/file-id="285303:1"/g)).toHaveLength(1);
    expect(rendered.match(/file-id="285303:2"/g)).toHaveLength(1);
    // Reply preview summarizes inline attachments cleanly without dumping image blobs.
    expect(rendered).toContain('<in-reply-to id="285303" sender="Bob (@bob)">teleproto冒烟测试\n\n[media: 图片X]\n\n图片2\n\n[media]\n\n[media]</in-reply-to>');
  });
});
