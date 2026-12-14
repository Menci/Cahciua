import { describe, expect, it } from 'vitest';

import { adaptDelete, adaptEdit, adaptMessage, adaptPinnedMessage, adaptServiceEvent } from './adaptation';
import { captureIngressMetadata } from './ingress-meta';

const span = (text: string, needle: string): { offset: number; length: number } => {
  const offset = text.indexOf(needle);
  if (offset === -1) throw new Error(`Missing test substring: ${needle}`);
  return { offset, length: needle.length };
};

describe('Telegram event adaptation', () => {
  it('builds structured RichTextNode[] without XML escaping, preserves nested entities inside unwrapped tags, and encodes custom_emoji', () => {
    const text = 'Hi <Alice> & bold italic #tag 😎';
    const msg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 1,
      date: 1700000001,
      text,
      entities: [
        { type: 'text_mention', offset: 3, length: 7, userId: 'u42' },
        { type: 'bold', offset: 13, length: 11 },
        { type: 'italic', offset: 18, length: 6 },
        { type: 'hashtag', offset: 25, length: 4 },
        { type: 'bold', offset: 25, length: 4 },
        { type: 'custom_emoji', offset: 30, length: 2, customEmojiId: '999', customEmojiSetName: 'cool_pack' },
      ],
      attachments: [],
    }, 1000));

    expect(msg.payload.plainText).toBe(text);
    expect(msg.payload.content).toEqual([
      { type: 'text', text: 'Hi ' },
      { type: 'link', href: 'tg://user?id=u42', children: [{ type: 'text', text: '<Alice>' }] },
      { type: 'text', text: ' & ' },
      {
        type: 'bold',
        children: [
          { type: 'text', text: 'bold ' },
          { type: 'italic', children: [{ type: 'text', text: 'italic' }] },
        ],
      },
      { type: 'text', text: ' ' },
      { type: 'bold', children: [{ type: 'text', text: '#tag' }] },
      { type: 'text', text: ' ' },
      { type: 'custom_emoji', id: '999', pack: 'cool_pack', fallback: '😎' },
    ]);
  });

  it('converts all supported entity types, keeps bare URLs and @mentions as plain text, supports expandable blockquotes, and passes through richContent', () => {
    const text = 'c1 preTS preRaw u1 s1 sp1 bq1 bq2 docs https://same.test https://a.test @bob #plain 🎉';
    const msg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 2,
      date: 1700000002,
      text,
      entities: [
        { type: 'code', ...span(text, 'c1') },
        { type: 'pre', ...span(text, 'preTS'), language: 'ts' },
        { type: 'pre', ...span(text, 'preRaw') },
        { type: 'underline', ...span(text, 'u1') },
        { type: 'strikethrough', ...span(text, 's1') },
        { type: 'spoiler', ...span(text, 'sp1') },
        { type: 'blockquote', ...span(text, 'bq1') },
        { type: 'blockquote', ...span(text, 'bq2'), collapsed: true },
        { type: 'text_link', ...span(text, 'docs'), url: 'https://docs.example/?a=1&b=2' },
        { type: 'text_link', ...span(text, 'https://same.test'), url: 'https://same.test' },
        { type: 'url', ...span(text, 'https://a.test') },
        { type: 'mention', ...span(text, '@bob') },
        { type: 'hashtag', ...span(text, '#plain') },
        { type: 'custom_emoji', ...span(text, '🎉'), customEmojiId: '777' },
      ],
      attachments: [],
    }, 1000));

    expect(msg.payload.content).toEqual([
      { type: 'code', text: 'c1' },
      { type: 'text', text: ' ' },
      { type: 'pre', text: 'preTS', lang: 'ts' },
      { type: 'text', text: ' ' },
      { type: 'pre', text: 'preRaw' },
      { type: 'text', text: ' ' },
      { type: 'underline', children: [{ type: 'text', text: 'u1' }] },
      { type: 'text', text: ' ' },
      { type: 'strike', children: [{ type: 'text', text: 's1' }] },
      { type: 'text', text: ' ' },
      { type: 'spoiler', children: [{ type: 'text', text: 'sp1' }] },
      { type: 'text', text: ' ' },
      { type: 'blockquote', children: [{ type: 'text', text: 'bq1' }] },
      { type: 'text', text: ' ' },
      { type: 'blockquote', expandable: true, children: [{ type: 'text', text: 'bq2' }] },
      { type: 'text', text: ' ' },
      { type: 'link', href: 'https://docs.example/?a=1&b=2', children: [{ type: 'text', text: 'docs' }] },
      { type: 'text', text: ' https://same.test https://a.test @bob #plain ' },
      { type: 'custom_emoji', id: '777', fallback: '🎉' },
    ]);

    const richMsg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 4,
      date: 1700000004,
      text: 'Title\n\nx^2',
      richContent: [
        { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] },
        { type: 'text', text: '\n\n' },
        { type: 'math_block', text: 'x^2' },
      ],
      attachments: [],
    }, 1000));
    expect(richMsg.payload.content).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] },
      { type: 'text', text: '\n\n' },
      { type: 'math_block', text: 'x^2' },
    ]);
    expect(richMsg.payload.plainText).toBe('Title\n\nx^2');

    const empty = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 3,
      date: 1700000003,
      text: '',
      entities: [],
      attachments: [],
    }, 1000));
    expect(empty.payload.content).toEqual([]);
    expect(empty.payload.plainText).toBe('');
  });

  it('adapts replyQuote and externalReply quotes as RichTextNode[] and omits empty quotes', () => {
    const msg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 5,
      date: 1700000005,
      text: 'replying',
      entities: [],
      replyToMessageId: 4,
      replyQuote: {
        text: 'quoted bold',
        entities: [{ type: 'bold', offset: 7, length: 4 }],
      },
      externalReply: {
        origin: { senderName: 'Channel' },
        quote: {
          text: 'ext italic',
          entities: [{ type: 'italic', offset: 4, length: 6 }],
        },
        mediaType: 'photo',
      },
      attachments: [],
    }, 1000));

    expect(msg.payload.replyQuote).toEqual([
      { type: 'text', text: 'quoted ' },
      { type: 'bold', children: [{ type: 'text', text: 'bold' }] },
    ]);
    expect(msg.payload.externalReply).toEqual({
      origin: { senderName: 'Channel' },
      quote: [
        { type: 'text', text: 'ext ' },
        { type: 'italic', children: [{ type: 'text', text: 'italic' }] },
      ],
      mediaType: 'photo',
    });

    const emptyQuotes = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 6,
      date: 1700000006,
      text: 'no quote',
      entities: [],
      replyQuote: { text: '' },
      externalReply: { origin: {}, quote: { text: '' } },
      attachments: [],
    }, 1000));

    expect(emptyQuotes.payload.replyQuote).toBeUndefined();
    expect(emptyQuotes.payload.externalReply).toBeUndefined();
  });

  it('adapts contact cards, edits, deletes, and service events cleanly', () => {
    const msg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 10,
      sender: { id: 'u1', firstName: 'Bob', isBot: false },
      date: 1700000010,
      text: '',
      entities: [],
      contact: { phoneNumber: '+1234', firstName: 'Carol', lastName: 'Li', userId: 'u9', vcard: 'BEGIN:VCARD' },
      attachments: [],
    }, 1000));

    expect(msg.payload.content).toEqual([
      { type: 'contact', name: 'Carol Li', phone: '+1234', uid: 'u9', vcard: 'BEGIN:VCARD' },
    ]);
    expect(msg.payload.plainText).toBe('Carol Li +1234 BEGIN:VCARD');

    const bareContact = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 11,
      date: 1700000011,
      text: '',
      entities: [],
      contact: { phoneNumber: '+5678', firstName: '', lastName: '', userId: '0', vcard: '' },
      attachments: [],
    }, 1000));
    expect(bareContact.payload.content).toEqual([
      { type: 'contact', name: '+5678', phone: '+5678' },
    ]);

    const edit = adaptEdit(captureIngressMetadata({
      chatId: '-1001',
      messageId: 10,
      date: 1700000010,
      editDate: 1700000020,
      text: 'edited',
      entities: [],
      attachments: [],
    }, 2000));
    expect(edit.payload).toMatchObject({
      type: 'edit',
      messageId: '10',
      content: [{ type: 'text', text: 'edited' }],
      plainText: 'edited',
    });

    const del = adaptDelete(captureIngressMetadata({ chatId: '-1001', messageIds: [10, 11] }, 3000));
    expect(del.payload).toEqual({ type: 'delete', messageIds: ['10', '11'] });

    const svc = adaptServiceEvent(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 12,
      date: 1700000030,
      text: '',
      entities: [],
      attachments: [],
      newChatMembers: [{ id: 'u2', firstName: 'Bob', isBot: false }],
    }, 4000));
    expect(svc?.payload).toEqual({
      type: 'service',
      action: { action: 'members_joined', members: [{ id: 'u2', displayName: 'Bob', isBot: false }] },
    });

    // Gateway handles title/photo/pin actions as chat_profile events.
    expect(adaptServiceEvent(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 13,
      date: 1700000031,
      text: '',
      entities: [],
      attachments: [],
      newChatTitle: 'Renamed Group',
    }, 4001))).toBeNull();

    expect(adaptPinnedMessage({
      source: 'userbot',
      chatId: '-1001',
      messageId: 42,
      sender: { id: 'u1', firstName: 'Alice', username: 'alice', isBot: false },
      date: 1700000050,
      text: 'Pinned notice',
    })).toEqual({
      messageId: '42',
      sender: { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false },
      plainText: 'Pinned notice',
      timestampSec: 1700000050,
    });
  });

  it('preserves monitored sender metadata (rank, role, avatarPhotoId) in adapted message and edit events', () => {
    const msg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 20,
      sender: {
        id: '123',
        firstName: 'Alice',
        lastName: 'Lin',
        username: 'alice',
        isBot: false,
        rank: '群宠',
        role: 'admin',
        avatarPhotoId: '987654321',
      },
      date: 1700000100,
      text: 'hi',
      entities: [],
      attachments: [],
    }, 5000));

    expect(msg.payload.sender).toEqual({
      id: '123',
      displayName: 'Alice Lin',
      username: 'alice',
      isBot: false,
      rank: '群宠',
      role: 'admin',
      avatarPhotoId: '987654321',
    });
  });

  it('propagates documentId, stickerSetShortName, stickerSetName, and emoji onto ChatAttachment', () => {
    const msg = adaptMessage(captureIngressMetadata({
      source: 'userbot',
      chatId: '-1001',
      messageId: 21,
      date: 1700000101,
      text: '',
      entities: [],
      attachments: [
        {
          type: 'sticker',
          mimeType: 'image/webp',
          width: 512,
          height: 512,
          documentId: '777001',
          stickerSetName: 'Cute Cats',
          stickerSetShortName: 'CuteCatsPack',
          emoji: '🐱',
        },
        {
          type: 'animation',
          mimeType: 'video/mp4',
          fileName: 'loop.mp4',
          width: 320,
          height: 240,
          duration: 3,
          documentId: '888001',
        },
      ],
    }, 5001));

    expect(msg.payload.attachments).toEqual([
      {
        type: 'sticker',
        mimeType: 'image/webp',
        width: 512,
        height: 512,
        documentId: '777001',
        stickerSetName: 'Cute Cats',
        stickerSetShortName: 'CuteCatsPack',
        emoji: '🐱',
      },
      {
        type: 'animation',
        mimeType: 'video/mp4',
        fileName: 'loop.mp4',
        width: 320,
        height: 240,
        duration: 3,
        documentId: '888001',
      },
    ]);
  });
});
