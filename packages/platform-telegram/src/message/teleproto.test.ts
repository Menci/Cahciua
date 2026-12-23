import bigInt from 'big-integer';
import { Api, Rich } from 'teleproto';
import { describe, expect, it, vi } from 'vitest';

import { extractMessageMediaHandles, fromTeleprotoEdit, fromTeleprotoMessage } from './teleproto';
import { ensureFullRichMessageForTesting } from '../userbot';

const entityMap = new Map<string, unknown>([
  ['1', new Api.User({ id: bigInt(1), accessHash: bigInt('987654321'), firstName: 'Alice', username: 'alice' })],
  ['-100999', new Api.Channel({ id: bigInt(999), accessHash: bigInt('111'), title: '[KAI]的幣圈策略分享', username: 'kai_signals', photo: new Api.ChatPhotoEmpty(), date: 100 })],
]);

describe('teleproto message adaptation', () => {
  it('keeps the service-message sender resolved from the event entity map', () => {
    const message = new Api.MessageService({
      id: 7,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      fromId: new Api.PeerUser({ userId: bigInt(1) }),
      date: 100,
      action: new Api.MessageActionChatAddUser({ users: [bigInt(2)] }),
    });
    const adapted = fromTeleprotoMessage(message, entityMap);
    expect(adapted).toMatchObject({
      messageId: 7,
      chatId: '-100123',
      sender: { id: '1', firstName: 'Alice', username: 'alice', accessHash: '987654321' },
      newChatMembers: [{ id: '2' }],
    });
  });

  it('adapts text, entities, media and in-chat reply metadata to canonical fields', () => {
    const message = new Api.Message({
      id: 8,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      fromId: new Api.PeerUser({ userId: bigInt(1) }),
      date: 101,
      message: 'hello',
      entities: [new Api.MessageEntityBold({ offset: 0, length: 5 })],
      replyTo: new Api.MessageReplyHeader({ replyToMsgId: 7 }),
    });
    message._finishInit({} as never, entityMap as never);
    expect(fromTeleprotoMessage(message, entityMap)).toMatchObject({
      text: 'hello',
      entities: [{ type: 'bold', offset: 0, length: 5 }],
      replyToMessageId: 7,
      sender: { id: '1', accessHash: '987654321' },
    });
  });

  it('captures a cross-channel external reply with channel title, quote, and media without polluting replyToMessageId', () => {
    const message = new Api.Message({
      id: 110893,
      peerId: new Api.PeerChannel({ channelId: bigInt(3767048038) }),
      fromId: new Api.PeerUser({ userId: bigInt(1) }),
      date: 1795282489,
      message: '卧槽👿我他妈花钱进的策略频道现在直接进了？？？',
      entities: [new Api.MessageEntityBold({ offset: 0, length: 24 })],
      replyTo: new Api.MessageReplyHeader({
        replyToPeerId: new Api.PeerChannel({ channelId: bigInt(999) }),
        replyToMsgId: 42,
        replyFrom: new Api.MessageFwdHeader({
          date: 1795280000,
          fromId: new Api.PeerChannel({ channelId: bigInt(999) }),
          channelPost: 42,
        }),
        quoteText: '站住反彈了 先分批  #ETH    #BTC',
        replyMedia: new Api.MessageMediaPhoto({
          photo: new Api.Photo({
            id: bigInt(1),
            accessHash: bigInt(2),
            fileReference: Buffer.alloc(0),
            date: 100,
            sizes: [],
            dcId: 1,
          }),
        }),
      }),
    });

    const adapted = fromTeleprotoMessage(message, entityMap);
    expect(adapted?.replyToMessageId).toBeUndefined();
    expect(adapted?.replyQuote).toBeUndefined();
    expect(adapted?.externalReply).toEqual({
      origin: {
        fromChatId: '-100999',
        sender: {
          id: '-100999',
          firstName: '[KAI]的幣圈策略分享',
          username: 'kai_signals',
          isBot: false,
        },
      },
      quote: { text: '站住反彈了 先分批  #ETH    #BTC' },
      mediaType: 'photo',
    });
  });

  it('leaves sender undefined on anonymous posts without fabricating a ghost user', () => {
    const message = new Api.Message({
      id: 9,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 102,
      message: 'anonymous post',
    });
    const service = new Api.MessageService({
      id: 10,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 103,
      action: new Api.MessageActionChatEditTitle({ title: 'Channel' }),
    });

    expect(fromTeleprotoMessage(message)?.sender).toBeUndefined();
    expect(fromTeleprotoMessage(service)?.sender).toBeUndefined();
  });

  it('classifies document media consistently for attachments and external reply media and maps unknown entities', () => {
    const voiceMedia = new Api.MessageMediaDocument({
      voice: true,
      document: new Api.Document({
        id: bigInt(50),
        accessHash: bigInt(1),
        fileReference: Buffer.alloc(0),
        date: 100,
        mimeType: 'audio/ogg',
        size: bigInt(256),
        dcId: 1,
        attributes: [new Api.DocumentAttributeAudio({ voice: true, duration: 3 })],
      }),
    });
    const message = new Api.Message({
      id: 11,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 104,
      message: 'x',
      entities: [new Api.MessageEntityFormattedDate({ offset: 0, length: 1, date: 100 })],
      media: voiceMedia,
      replyTo: new Api.MessageReplyHeader({
        replyToPeerId: new Api.PeerChannel({ channelId: bigInt(999) }),
        replyToMsgId: 5,
        replyMedia: voiceMedia,
      }),
    });

    const adapted = fromTeleprotoMessage(message, entityMap);
    expect(adapted?.entities).toEqual([{ type: 'unknown', offset: 0, length: 1 }]);
    expect(adapted?.attachments).toEqual([{ type: 'voice', duration: 3, fileName: undefined, mimeType: 'audio/ogg' }]);
    expect(adapted?.externalReply?.mediaType).toBe('voice');
  });

  it('extracts runtime fromRank on messages/edits and avatarPhotoId only from non-empty UserProfilePhoto', () => {
    const userWithPhoto = new Api.User({
      id: bigInt(42),
      accessHash: bigInt('555'),
      firstName: 'Alice',
      lastName: 'Chen',
      username: 'alice',
      photo: new Api.UserProfilePhoto({
        photoId: bigInt('9876543210123456789'),
        dcId: 5,
      }),
    });
    const userWithoutPhoto = new Api.User({
      id: bigInt(43),
      firstName: 'Bob',
      photo: new Api.UserProfilePhotoEmpty(),
    });
    const entities = new Map<string, unknown>([
      ['42', userWithPhoto],
      ['43', userWithoutPhoto],
    ]);

    const message = new Api.Message({
      id: 20,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      fromId: new Api.PeerUser({ userId: bigInt(42) }),
      date: 200,
      message: 'hello',
    });
    Object.assign(message, { fromRank: '群宠' });

    const adapted = fromTeleprotoMessage(message, entities);
    expect(adapted?.sender).toMatchObject({
      id: '42',
      firstName: 'Alice',
      lastName: 'Chen',
      username: 'alice',
      tag: '群宠',
      avatarPhotoId: '9876543210123456789',
    });

    const editMsg = new Api.Message({
      id: 20,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      fromId: new Api.PeerUser({ userId: bigInt(42) }),
      date: 200,
      editDate: 210,
      message: 'edited',
    });
    Object.assign(editMsg, { fromRank: '核心成员' });
    const adaptedEdit = fromTeleprotoEdit(editMsg, entities);
    expect(adaptedEdit?.sender).toMatchObject({
      id: '42',
      tag: '核心成员',
      avatarPhotoId: '9876543210123456789',
    });

    const noPhotoMsg = new Api.Message({
      id: 21,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      fromId: new Api.PeerUser({ userId: bigInt(43) }),
      date: 201,
      message: 'hi',
    });
    Object.assign(noPhotoMsg, { fromRank: '' });
    const adaptedNoPhoto = fromTeleprotoMessage(noPhotoMsg, entities);
    expect(adaptedNoPhoto?.sender?.avatarPhotoId).toBeUndefined();
    expect(adaptedNoPhoto?.sender?.tag).toBeUndefined();
  });

  it('extracts newChatPhotoId on MessageActionChatEditPhoto when photo is Api.Photo', () => {
    const withPhoto = new Api.MessageService({
      id: 30,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      fromId: new Api.PeerUser({ userId: bigInt(42) }),
      date: 300,
      action: new Api.MessageActionChatEditPhoto({
        photo: new Api.Photo({
          id: bigInt('555123456'),
          accessHash: bigInt(1),
          fileReference: Buffer.alloc(0),
          date: 300,
          sizes: [],
          dcId: 2,
        }),
      }),
    });
    const adapted = fromTeleprotoMessage(withPhoto);
    expect(adapted).toMatchObject({
      chatId: '-100123',
      newChatPhoto: true,
      newChatPhotoId: '555123456',
    });

    const emptyPhoto = new Api.MessageService({
      id: 31,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 301,
      action: new Api.MessageActionChatEditPhoto({
        photo: new Api.PhotoEmpty({ id: bigInt(0) }),
      }),
    });
    const adaptedEmpty = fromTeleprotoMessage(emptyPhoto);
    expect(adaptedEmpty?.newChatPhoto).toBe(true);
    expect(adaptedEmpty?.newChatPhotoId).toBeUndefined();
  });

  it('extracts documentId, dimensions, emoji, and sticker set refs for stickers and animations', () => {
    const staticStickerMsg = new Api.Message({
      id: 40,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 400,
      message: '',
      media: new Api.MessageMediaDocument({
        document: new Api.Document({
          id: bigInt('777001'),
          accessHash: bigInt(11),
          fileReference: Buffer.alloc(0),
          date: 400,
          mimeType: 'image/webp',
          size: bigInt(512),
          dcId: 2,
          attributes: [
            new Api.DocumentAttributeSticker({
              alt: '🐱',
              stickerset: new Api.InputStickerSetID({ id: bigInt(42), accessHash: bigInt(99) }),
            }),
            new Api.DocumentAttributeImageSize({ w: 512, h: 512 }),
            new Api.DocumentAttributeFilename({ fileName: 'sticker.webp' }),
          ],
        }),
      }),
    });

    const videoStickerMsg = new Api.Message({
      id: 41,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 401,
      message: '',
      media: new Api.MessageMediaDocument({
        document: new Api.Document({
          id: bigInt('777002'),
          accessHash: bigInt(12),
          fileReference: Buffer.alloc(0),
          date: 401,
          mimeType: 'video/webm',
          size: bigInt(1024),
          dcId: 2,
          attributes: [
            new Api.DocumentAttributeSticker({
              alt: '🔥',
              stickerset: new Api.InputStickerSetShortName({ shortName: 'FirePack' }),
            }),
            new Api.DocumentAttributeVideo({ w: 512, h: 512, duration: 2.6 }),
          ],
        }),
      }),
    });

    const animationMsg = new Api.Message({
      id: 42,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 402,
      message: '',
      media: new Api.MessageMediaDocument({
        document: new Api.Document({
          id: bigInt('888001'),
          accessHash: bigInt(13),
          fileReference: Buffer.alloc(0),
          date: 402,
          mimeType: 'video/mp4',
          size: bigInt(2048),
          dcId: 2,
          attributes: [
            new Api.DocumentAttributeAnimated(),
            new Api.DocumentAttributeVideo({ w: 320, h: 240, duration: 3.4, supportsStreaming: true }),
            new Api.DocumentAttributeFilename({ fileName: 'cat.mp4' }),
          ],
        }),
      }),
    });

    expect(fromTeleprotoMessage(staticStickerMsg)?.attachments).toEqual([{
      type: 'sticker',
      documentId: '777001',
      width: 512,
      height: 512,
      emoji: '🐱',
      isAnimatedSticker: false,
      isVideoSticker: false,
      stickerSetId: '42',
      stickerSetAccessHash: '99',
      fileName: 'sticker.webp',
      mimeType: 'image/webp',
    }]);

    expect(fromTeleprotoMessage(videoStickerMsg)?.attachments).toEqual([{
      type: 'sticker',
      documentId: '777002',
      width: 512,
      height: 512,
      duration: 3,
      emoji: '🔥',
      isAnimatedSticker: false,
      isVideoSticker: true,
      stickerSetShortName: 'FirePack',
      fileName: undefined,
      mimeType: 'video/webm',
    }]);

    expect(fromTeleprotoMessage(animationMsg)?.attachments).toEqual([{
      type: 'animation',
      documentId: '888001',
      width: 320,
      height: 240,
      duration: 3,
      fileName: 'cat.mp4',
      mimeType: 'video/mp4',
    }]);
  });

  it('captures collapsed blockquote entities and parses Api.RichMessage trees with plainText and custom emojis', () => {
    const collapsedMsg = new Api.Message({
      id: 40,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 400,
      message: 'long quote',
      entities: [new Api.MessageEntityBlockquote({ offset: 0, length: 10, collapsed: true })],
    });
    expect(fromTeleprotoMessage(collapsedMsg)?.entities).toEqual([
      { type: 'blockquote', offset: 0, length: 10, collapsed: true },
    ]);

    const richMessage = new Api.RichMessage({
      blocks: [
        new Api.PageBlockHeading1({ text: new Api.TextPlain({ text: 'Title' }) }),
        new Api.PageBlockParagraph({
          text: new Api.TextConcat({
            texts: [
              new Api.TextBold({ text: new Api.TextPlain({ text: 'Bold' }) }),
              new Api.TextPlain({ text: ' ' }),
              new Api.TextSpoiler({ text: new Api.TextPlain({ text: 'secret' }) }),
              new Api.TextPlain({ text: ' ' }),
              new Api.TextMath({ source: 'a < b' }),
              new Api.TextPlain({ text: ' ' }),
              new Api.TextUrl({
                text: new Api.TextPlain({ text: 'https://bare.example' }),
                url: 'https://bare.example',
                webpageId: bigInt(0),
              }),
              new Api.TextPlain({ text: ' ' }),
              new Api.TextUrl({
                text: new Api.TextPlain({ text: 'Docs' }),
                url: 'https://docs.example',
                webpageId: bigInt(0),
              }),
              new Api.TextPlain({ text: ' ' }),
              new Api.TextMentionName({ text: new Api.TextPlain({ text: 'Alice' }), userId: bigInt(42) }),
              new Api.TextPlain({ text: ' ' }),
              new Api.TextCustomEmoji({ documentId: bigInt(9001), alt: '😎' }),
            ],
          }),
        }),
        new Api.PageBlockPreformatted({ text: new Api.TextPlain({ text: 'const x = 1;' }), language: 'ts' }),
        new Api.PageBlockBlockquote({
          collapsed: true,
          text: new Api.TextPlain({ text: 'Quoted' }),
          caption: new Api.TextPlain({ text: 'Author' }),
        }),
        new Api.PageBlockMath({ source: 'E = mc^2' }),
        new Api.PageBlockTable({
          title: new Api.TextPlain({ text: 'Metrics' }),
          rows: [
            new Api.PageTableRow({
              cells: [
                new Api.PageTableCell({ header: true, alignCenter: true, colspan: 2, text: new Api.TextPlain({ text: 'H' }) }),
              ],
            }),
            new Api.PageTableRow({
              cells: [
                new Api.PageTableCell({ text: new Api.TextPlain({ text: '1' }) }),
                new Api.PageTableCell({ alignRight: true, text: new Api.TextPlain({ text: '2' }) }),
              ],
            }),
          ],
        }),
        new Api.PageBlockOrderedList({
          start: 3,
          items: [
            new Api.PageListOrderedItemText({ checkbox: true, checked: true, text: new Api.TextPlain({ text: 'done' }) }),
            new Api.PageListOrderedItemText({ checkbox: true, checked: false, text: new Api.TextPlain({ text: 'todo' }) }),
          ],
        }),
        new Api.PageBlockDetails({
          open: true,
          title: new Api.TextPlain({ text: 'More' }),
          blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Hidden' }) })],
        }),
        new Api.PageBlockDivider(),
        new Api.PageBlockPhoto({
          photoId: bigInt(1),
          caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'Cat' }), credit: new Api.TextEmpty() }),
        }),
        new Api.PageBlockFooter({ text: new Api.TextPlain({ text: 'Fin' }) }),
        new Api.PageBlockChannel({
          channel: new Api.ChannelForbidden({ id: bigInt(7), accessHash: bigInt(8), title: 'Locked' }),
        }),
        new Api.PageBlockChannel({ channel: new Api.ChatEmpty({ id: bigInt(9) }) }),
        new Api.PageBlockRelatedArticles({
          title: new Api.TextPlain({ text: 'Related' }),
          articles: [
            new Api.PageRelatedArticle({ url: 'https://example.com/a', webpageId: bigInt(1), title: '' }),
            new Api.PageRelatedArticle({ url: 'https://example.com/b', webpageId: bigInt(2), title: 'Named' }),
          ],
        }),
      ],
      photos: [],
      documents: [],
    });

    const msg = new Api.Message({
      id: 41,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 401,
      message: '',
    });
    msg.richMessage = richMessage;
    const adapted = fromTeleprotoMessage(msg);
    expect(adapted?.richContentTruncated).toBeUndefined();
    expect(adapted?.text).toBe(Rich.toPlainText(richMessage));
    expect(adapted?.richContent).toEqual([
      { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] },
      { type: 'text', text: '\n\n' },
      { type: 'bold', children: [{ type: 'text', text: 'Bold' }] },
      { type: 'text', text: ' ' },
      { type: 'spoiler', children: [{ type: 'text', text: 'secret' }] },
      { type: 'text', text: ' ' },
      { type: 'math', text: 'a < b' },
      { type: 'text', text: ' https://bare.example ' },
      { type: 'link', href: 'https://docs.example', children: [{ type: 'text', text: 'Docs' }] },
      { type: 'text', text: ' ' },
      { type: 'link', href: 'tg://user?id=42', children: [{ type: 'text', text: 'Alice' }] },
      { type: 'text', text: ' ' },
      { type: 'custom_emoji', id: '9001', fallback: '😎' },
      { type: 'text', text: '\n\n' },
      { type: 'pre', text: 'const x = 1;', lang: 'ts' },
      { type: 'text', text: '\n\n' },
      {
        type: 'blockquote',
        expandable: true,
        children: [
          { type: 'text', text: 'Quoted\n' },
          { type: 'footer', children: [{ type: 'text', text: 'Author' }] },
        ],
      },
      { type: 'text', text: '\n\n' },
      { type: 'math_block', text: 'E = mc^2' },
      { type: 'text', text: '\n\n' },
      {
        type: 'table',
        caption: [{ type: 'text', text: 'Metrics' }],
        rows: [
          { cells: [{ header: true, align: 'center', colspan: 2, children: [{ type: 'text', text: 'H' }] }] },
          { cells: [{ children: [{ type: 'text', text: '1' }] }, { align: 'right', children: [{ type: 'text', text: '2' }] }] },
        ],
      },
      { type: 'text', text: '\n\n' },
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [
          { checked: true, children: [{ type: 'text', text: 'done' }] },
          { checked: false, children: [{ type: 'text', text: 'todo' }] },
        ],
      },
      { type: 'text', text: '\n\n' },
      {
        type: 'details',
        open: true,
        summary: [{ type: 'text', text: 'More' }],
        children: [{ type: 'text', text: 'Hidden' }],
      },
      { type: 'text', text: '\n\n' },
      { type: 'hr' },
      { type: 'text', text: '\n\n[photo: Cat]\n\n' },
      { type: 'footer', children: [{ type: 'text', text: 'Fin' }] },
      { type: 'text', text: '\n\n[channel: Locked]\n\n[channel]\n\nRelated\nhttps://example.com/a\n' },
      { type: 'link', href: 'https://example.com/b', children: [{ type: 'text', text: 'Named' }] },
    ]);
  });

  it('marks truncated rich messages for gateway resolution and fetches via fetchRichMessage() only when part is true', async () => {
    const truncated = new Api.Message({
      id: 42,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 402,
      editDate: 405,
      message: '',
    });
    truncated.richMessage = new Api.RichMessage({ part: true, blocks: [], photos: [], documents: [] });
    expect(fromTeleprotoMessage(truncated)?.richContentTruncated).toBe(true);
    expect(fromTeleprotoEdit(truncated)?.richContentTruncated).toBe(true);

    const fetchSpy = vi.fn(async () => truncated);
    truncated.fetchRichMessage = fetchSpy;

    await ensureFullRichMessageForTesting(truncated);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const complete = new Api.Message({
      id: 43,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 403,
      message: '',
    });
    complete.richMessage = new Api.RichMessage({ part: false, blocks: [], photos: [], documents: [] });
    const skipSpy = vi.fn(async () => complete);
    complete.fetchRichMessage = skipSpy;
    await ensureFullRichMessageForTesting(complete);
    expect(skipSpy).not.toHaveBeenCalled();
  });

  it('extracts embedded rich-message photos, videos, animations, audio, documents, inline TextImage, and rich captions with aligned media handles', () => {
    const photo1 = new Api.Photo({
      id: bigInt(101),
      accessHash: bigInt(1),
      fileReference: Buffer.from('p1'),
      date: 100,
      sizes: [new Api.PhotoSize({ type: 'y', w: 800, h: 600, size: 1000 })],
      dcId: 2,
    });
    const photo2 = new Api.Photo({
      id: bigInt(102),
      accessHash: bigInt(2),
      fileReference: Buffer.from('p2'),
      date: 100,
      sizes: [new Api.PhotoSize({ type: 'y', w: 640, h: 480, size: 900 })],
      dcId: 2,
    });
    const videoDoc = new Api.Document({
      id: bigInt(201),
      accessHash: bigInt(3),
      fileReference: Buffer.from('v1'),
      date: 100,
      mimeType: 'video/mp4',
      size: bigInt(5000),
      dcId: 2,
      attributes: [
        new Api.DocumentAttributeVideo({ duration: 12, w: 1280, h: 720 }),
        new Api.DocumentAttributeFilename({ fileName: 'clip.mp4' }),
      ],
    });
    const gifDoc = new Api.Document({
      id: bigInt(202),
      accessHash: bigInt(4),
      fileReference: Buffer.from('g1'),
      date: 100,
      mimeType: 'video/mp4',
      size: bigInt(2000),
      dcId: 2,
      attributes: [
        new Api.DocumentAttributeAnimated(),
        new Api.DocumentAttributeVideo({ duration: 3, w: 320, h: 240 }),
      ],
    });
    const inlineImgDoc = new Api.Document({
      id: bigInt(203),
      accessHash: bigInt(5),
      fileReference: Buffer.from('img1'),
      date: 100,
      mimeType: 'image/png',
      size: bigInt(1500),
      dcId: 2,
      attributes: [],
    });

    const richMessage = new Api.RichMessage({
      blocks: [
        new Api.PageBlockParagraph({
          text: new Api.TextConcat({
            texts: [
              new Api.TextPlain({ text: 'Intro ' }),
              new Api.TextImage({ documentId: bigInt(203), w: 64, h: 64 }),
            ],
          }),
        }),
        new Api.PageBlockPhoto({
          photoId: bigInt(101),
          caption: new Api.PageCaption({
            text: new Api.TextBold({ text: new Api.TextPlain({ text: '图一' }) }),
            credit: new Api.TextPlain({ text: 'Alice\n\n' }),
          }),
        }),
        new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Middle' }) }),
        new Api.PageBlockCollage({
          items: [
            new Api.PageBlockPhoto({
              photoId: bigInt(102),
              spoiler: true,
              caption: new Api.PageCaption({ text: new Api.TextEmpty(), credit: new Api.TextEmpty() }),
            }),
            // Duplicate photo reference reuses index 1 cleanly without duplicating attachments.
            new Api.PageBlockPhoto({
              photoId: bigInt(101),
              caption: new Api.PageCaption({ text: new Api.TextEmpty(), credit: new Api.TextEmpty() }),
            }),
          ],
          caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'Album cap' }), credit: new Api.TextEmpty() }),
        }),
        new Api.PageBlockVideo({
          videoId: bigInt(201),
          caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'Demo video' }), credit: new Api.TextEmpty() }),
        }),
        new Api.PageBlockVideo({
          videoId: bigInt(202),
          caption: new Api.PageCaption({ text: new Api.TextEmpty(), credit: new Api.TextEmpty() }),
        }),
      ],
      photos: [photo1, photo2],
      documents: [videoDoc, gifDoc, inlineImgDoc],
    });

    const msg = new Api.Message({
      id: 99,
      peerId: new Api.PeerChannel({ channelId: bigInt(123) }),
      date: 500,
      message: '',
    });
    msg.richMessage = richMessage;

    const adapted = fromTeleprotoMessage(msg);
    expect(adapted?.attachments).toEqual([
      { type: 'photo', documentId: '203', width: 64, height: 64, mimeType: 'image/png' },
      { type: 'photo', width: 800, height: 600 },
      { type: 'photo', width: 640, height: 480 },
      { type: 'video', width: 1280, height: 720, duration: 12, fileName: 'clip.mp4', mimeType: 'video/mp4' },
      { type: 'animation', documentId: '202', width: 320, height: 240, duration: 3, mimeType: 'video/mp4' },
    ]);
    expect(adapted?.richContent).toEqual([
      { type: 'text', text: 'Intro ' },
      { type: 'attachment', index: 0 },
      { type: 'text', text: '\n\n' },
      {
        type: 'attachment',
        index: 1,
        caption: [
          { type: 'bold', children: [{ type: 'text', text: '图一' }] },
          { type: 'text', text: ' — Alice' },
        ],
      },
      { type: 'text', text: '\n\nMiddle\n\n' },
      { type: 'spoiler', children: [{ type: 'attachment', index: 2 }] },
      { type: 'text', text: '\n\n' },
      { type: 'attachment', index: 1 },
      { type: 'text', text: '\n' },
      { type: 'footer', children: [{ type: 'text', text: 'Album cap' }] },
      { type: 'text', text: '\n\n' },
      { type: 'attachment', index: 3, caption: [{ type: 'text', text: 'Demo video' }] },
      { type: 'text', text: '\n\n' },
      { type: 'attachment', index: 4 },
    ]);
    expect(adapted?.text).not.toContain('[photo');
    expect(adapted?.text).not.toContain('[video');
    expect(adapted?.text).toContain('Intro');
    expect(adapted?.text).toContain('Middle');
    expect(adapted?.text).toContain('Demo video');

    const handles = extractMessageMediaHandles(msg);
    expect(handles).toHaveLength(5);
    expect(handles[0]).toBeInstanceOf(Api.MessageMediaDocument);
    expect(handles[1]).toBeInstanceOf(Api.MessageMediaPhoto);
    expect((handles[1] as Api.MessageMediaPhoto).photo).toBe(photo1);
    expect((handles[2] as Api.MessageMediaPhoto).photo).toBe(photo2);
    expect((handles[3] as Api.MessageMediaDocument).document).toBe(videoDoc);
    expect((handles[4] as Api.MessageMediaDocument).document).toBe(gifDoc);
  });
});
