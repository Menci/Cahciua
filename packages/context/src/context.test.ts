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

import { applyPromptMediaBudget, computeDowngradeCount } from './media-budget';
import { renderOldMessages, renderTimelinePrompt, renderVisualXml } from './render';
import { reduceChatEvents } from './timeline';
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
            thumbnailWebp: b64('sticker-strip'),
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

    const envelope = renderTimelinePrompt(timeline, {
      chatId: '-1001',
      lookupCustomEmoji: id => customEmojis.get(id) ?? null,
    });

    // Verify all images are inline inside their semantic containers and carry typed ImageMeta
    const rawParts = flattenPromptEnvelope(envelope);
    const seenMetas: Array<ImageMeta | undefined> = [];
    for (const p of rawParts) {
      if (p.kind === 'image') seenMetas.push(p.meta);
    }
    // 4 images: alice avatar, body ce-1, sticker strip, reaction ce-1
    expect(seenMetas).toHaveLength(4);
    expect(seenMetas[0]).toMatchObject({ kind: 'avatar', subject: 'Alice' });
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

    const env = renderTimelinePrompt(full, { chatId: '-1001', lookupCustomEmoji: () => null });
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

    // Incremental slice after checkpoint 2 matches g1 identically
    const sliced = reduceChatEvents(events, {
      botUserId: 'bot',
      frozenCheckpoints: [2],
      slice: { afterEventId: 2 },
      initialChatProfile: { title: 'Dev' },
      lookupMessageSnapshot: () => undefined,
      lookupMessageLinkPreviews: () => undefined,
    });
    const slicedEnv = renderTimelinePrompt(sliced, { chatId: '-1001', lookupCustomEmoji: () => null });
    const slicedText = flattenPromptEnvelope(slicedEnv).map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(slicedText).toBe(g1);
  });

  it('computes exact, headroom, and batch downgrade counts and renders read_image / read_old_messages uniformly', () => {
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

    const oldParts = renderOldMessages(
      [makeEvent(1, { type: 'message', messageId: 'm1', sender: alice, plainText: 'old', content: [{ type: 'text', text: 'old' }], attachments: [] })],
      {
        chatId: '-1001',
        botUserId: 'bot',
        lookupCustomEmoji: () => null,
        lookupMessageSnapshot: () => undefined,
        lookupMessageLinkPreviews: () => undefined,
      },
    );
    const oldText = oldParts.map(p => (p.kind === 'text' ? p.text : '')).join('');
    expect(oldText).toContain('<message id="m1"');
    expect(oldText).not.toContain('<user-profile');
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
        sender: { ...alice, memoryRevisionId: 1 },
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
        sender: { ...alice, memoryRevisionId: 2 },
        plainText: 'second',
        content: [{ type: 'text', text: 'second' }],
        attachments: [],
      }),
      // Alice appears with cleared rev 3 -> <user-updated><memory removed="true"/>
      makeEvent(4, {
        type: 'message',
        messageId: 'm4',
        sender: { ...alice, memoryRevisionId: 3 },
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
      memoryLimits: { maxUserChars: 1500, maxChatChars: 6000 },
    });
    const text = flattenPromptEnvelope(prompt).map(p => (p.kind === 'text' ? p.text : '')).join('');

    expect(text).toContain('<chat-profile>\n<memory chars="37" max-chars="6000">\n[2026-12-10] Weekly standup on Monday\n</memory>\n</chat-profile>');
    expect(text).toContain('<user-profile uid="u1"');
    expect(text).toContain('<memory chars="40" max-chars="1500">\n[2026-12-01] Writes Rust &amp; TypeScript &lt;3\n</memory>');
    expect(text).toContain('<user-updated uid="u1"');
    expect(text).toContain('[2026-12-16] Flying to Tokyo');
    expect(text).toContain('<memory removed="true"/>');
    expect(text).not.toContain('<user-updated uid="u2"');
  });
});
