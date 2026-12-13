import type { ChatExternalReply, ChatUser, ContextPass, ContextSegment, RichTextNode, StoredChatEvent } from '@cahciua/contracts';
import { describe, expect, it } from 'vitest';

import { estimateSegmentsTokens } from './format';
import {
  buildContext,
  createUserRenamePass,
  renderOldMessagesXml,
} from './project';

const segmentsToXml = (segments: readonly ContextSegment[]): string =>
  segments
    .flatMap(seg => seg.content.map(p => (p.type === 'text' ? p.text : '[thumbnail]')))
    .join('\n');

const asRichText = (body: string | RichTextNode[]): RichTextNode[] =>
  typeof body === 'string' ? [{ type: 'text', text: body }] : body;

const richPlainText = (nodes: readonly RichTextNode[]): string =>
  nodes.map(n => {
    switch (n.type) {
    case 'text':
    case 'code':
    case 'pre':
      return n.text;
    case 'custom_emoji':
      return n.fallback;
    case 'contact':
      return [n.name, n.phone, n.vcard].filter(Boolean).join(' ');
    default:
      return richPlainText(n.children);
    }
  }).join('');

const alice: ChatUser = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false };
const bob: ChatUser = { id: 'u2', displayName: 'Bob', username: 'bob', isBot: false };
const bot: ChatUser = { id: 'bot1', displayName: 'Cahciua', username: 'cahciua_bot', isBot: true };

const msg = (
  id: number,
  messageId: string,
  body: string | RichTextNode[],
  opts: {
    sender?: ChatUser;
    receivedAtMs?: number;
    isSelfSent?: boolean;
    animationHash?: string;
    thumbnailWebp?: string;
    replyToMessageId?: string;
    replyQuote?: RichTextNode[];
    externalReply?: ChatExternalReply;
  } = {},
): StoredChatEvent => {
  const content = asRichText(body);
  return {
    id,
    event: {
      chatId: '-1001',
      receivedAtMs: opts.receivedAtMs ?? id * 1000,
      timestampSec: Math.floor((opts.receivedAtMs ?? id * 1000) / 1000),
      utcOffsetMin: 480,
      payload: {
        type: 'message',
        messageId,
        sender: opts.sender ?? alice,
        content,
        plainText: richPlainText(content),
        attachments: opts.animationHash
          ? [{ type: 'animation', animationHash: opts.animationHash }]
          : opts.thumbnailWebp
            ? [{ type: 'photo', thumbnailWebp: opts.thumbnailWebp }]
            : [],
        ...(opts.isSelfSent ? { isSelfSent: true } : {}),
        ...(opts.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
        ...(opts.replyQuote ? { replyQuote: opts.replyQuote } : {}),
        ...(opts.externalReply ? { externalReply: opts.externalReply } : {}),
      },
    },
  };
};

const edit = (id: number, messageId: string, body: string | RichTextNode[], sender: ChatUser = alice): StoredChatEvent => {
  const content = asRichText(body);
  return {
    id,
    event: {
      chatId: '-1001',
      receivedAtMs: id * 1000,
      timestampSec: id,
      utcOffsetMin: 480,
      payload: { type: 'edit', messageId, sender, content, plainText: richPlainText(content), attachments: [] },
    },
  };
};

const del = (id: number, messageIds: string[]): StoredChatEvent => ({
  id,
  event: {
    chatId: '-1001',
    receivedAtMs: id * 1000,
    timestampSec: id,
    utcOffsetMin: 480,
    payload: { type: 'delete', messageIds },
  },
});

describe('buildContext (unified frozenCheckpoints model)', () => {
  it('appends <message-edited>/<message-deleted> across checkpoint buckets and keeps prior folded prefixes immutable across multiple Probe turns', () => {
    const events: StoredChatEvent[] = [
      msg(1, '10', 'seen original'),
      msg(2, '20', 'unseen typo'),
      edit(3, '10', 'seen updated'),
      edit(4, '20', 'unseen fixed'),
      del(5, ['20']),
    ];

    const probe2 = buildContext(events, {}, { frozenCheckpoints: [1] });
    const xml2 = segmentsToXml(probe2.segments);
    expect(probe2.segments[0]!.content[0]!.type === 'text' && probe2.segments[0]!.content[0]!.text).toContain('seen original');
    expect(xml2).toContain('<message-edited id="10"');
    expect(xml2).toContain('seen updated');
    expect(xml2).toContain('id="20"');
    expect(xml2).toContain('deleted="true"');
    expect(xml2).not.toContain('unseen typo');
    expect(xml2).not.toContain('<message-edited id="20"');
    expect(xml2).not.toContain('<message-deleted id="20"');

    const probe3 = buildContext([...events, edit(6, '10', 'seen v3')], {}, { frozenCheckpoints: [1, 5] });
    expect(probe3.segments.slice(0, probe2.segments.length).map(s => segmentsToXml([s]))).toEqual(
      probe2.segments.map(s => segmentsToXml([s])),
    );
    expect(segmentsToXml(probe3.segments.slice(probe2.segments.length))).toContain('seen v3');
  });

  it('produces Primary warm deltas (emitAfterId) excluding self actions and coalescing/superseding pre-watermark edits', () => {
    const events: StoredChatEvent[] = [
      msg(1, '10', 'before wm'),
      msg(2, '11', 'bot reply', { sender: bot, isSelfSent: true }),
      edit(3, '10', 'edit 1'),
      edit(4, '10', 'edit 2'),
      msg(5, '12', 'after wm'),
      edit(6, '12', 'after wm fixed'),
      del(7, ['10']),
    ];

    const res = buildContext(events, { botUserId: 'bot1' }, {
      frozenCheckpoints: [1],
      emitAfterId: 1,
      excludeSelfActions: true,
    });
    const xml = segmentsToXml(res.segments);

    expect(res.lastFedEventId).toBe(7);
    expect(res.hasExternalEvents).toBe(true);
    expect(xml).not.toContain('bot reply');
    expect(xml).toContain('after wm fixed');
    expect(xml).not.toContain('<message-edited id="12"');
    expect(xml).not.toContain('edit 2');
    expect(xml).toContain('<message-deleted id="10"');
  });

  it('hydrates custom emojis without double-escaping pack names, gates descriptions by media kind, and preserves native thumbnail buffers', () => {
    const rawWebp = Buffer.from('fake-webp-thumbnail');
    const webp = rawWebp.toString('base64');

    const events: StoredChatEvent[] = [
      msg(1, '30', [
        { type: 'text', text: 'cool ' },
        { type: 'custom_emoji', id: '555', pack: 'Cats & Dogs', fallback: '😎' },
      ], { animationHash: 'anim1' }),
      msg(2, '31', 'raw photo', { thumbnailWebp: webp }),
    ];

    const res = buildContext(events, {
      lookupDescription: (key, kind) => {
        if (kind === 'custom_emoji' && key === 'emoji:555') return { altText: 'sunglasses grin', stickerSetName: 'Cats & Dogs' };
        if (kind === 'animation' && key === 'anim1') return { altText: 'dancing cat' };
        return null;
      },
    });

    const xml = segmentsToXml(res.segments);
    expect(xml).toContain('cool <custom-emoji pack="Cats &amp; Dogs">sunglasses grin</custom-emoji>');
    expect(xml).toContain('<animation type="animation" file-id="30:0">dancing cat</animation>');
    expect(res.segments[1]!.content.find(p => p.type === 'image')).toEqual({
      type: 'image',
      data: rawWebp,
      mimeType: 'image/webp',
    });
    expect(estimateSegmentsTokens([
      { receivedAtMs: 1000, content: [{ type: 'text', text: 'abc' }] },
      { receivedAtMs: 2000, content: [{ type: 'text', text: 'abcd' }, { type: 'image', data: rawWebp, mimeType: 'image/webp' }] },
    ])).toBe(104);
  });

  it('renders inline tool_call events, supports ContextPass first-appearance user metadata across compaction cursors, and renders old messages', () => {
    const avatars = new Map([['u1', 'cat-avatar'], ['u2', 'dog-avatar']]);
    const userAvatarPass: ContextPass = {
      beforeEvent(stored, state, emit) {
        if (!emit || stored.event.payload.type !== 'message' || !stored.event.payload.sender) return [];
        const user = stored.event.payload.sender;
        if (state.seenUsers.has(user.id)) return [];
        const avatar = avatars.get(user.id);
        if (!avatar) return [];
        return [{
          receivedAtMs: stored.event.receivedAtMs,
          content: [{ type: 'text', text: `<user-profile id="${user.id}" avatar="${avatar}"/>` }],
        }];
      },
    };
    const passes = [createUserRenamePass(), userAvatarPass];

    const toolEvent: StoredChatEvent = {
      id: 4,
      event: {
        chatId: '-1001',
        receivedAtMs: 4000,
        timestampSec: 4,
        utcOffsetMin: 480,
        payload: { type: 'tool_call', callId: 'c1', name: 'bash', args: '{"command":"ls"}', result: 'ok' },
      },
    };

    const events: StoredChatEvent[] = [
      msg(1, '1', 'first', { sender: alice, receivedAtMs: 1000 }),
      msg(2, '2', 'second', { sender: alice, receivedAtMs: 2000 }),
      msg(3, '3', 'hi', { sender: bob, receivedAtMs: 3000 }),
      toolEvent,
    ];

    const fullXml = segmentsToXml(buildContext(events, {}, { passes }).segments);
    expect(fullXml.match(/<user-profile id="u1"/g)).toHaveLength(1);
    expect(fullXml.match(/<user-profile id="u2"/g)).toHaveLength(1);
    expect(fullXml).toContain('<tool-call name="bash"');

    const deltaXml = segmentsToXml(buildContext(events, {}, {
      frozenCheckpoints: [1],
      emitAfterId: 1,
      excludeSelfActions: true,
      passes,
    }).segments);
    expect(deltaXml).not.toContain('<user-profile id="u1"');
    expect(deltaXml).toContain('<user-profile id="u2" avatar="dog-avatar"/>');
    expect(deltaXml).not.toContain('<tool-call');

    const oldXml = renderOldMessagesXml([events[0]!, edit(5, '1', 'revised'), del(6, ['1', '999'])]);
    expect(oldXml).toContain('deleted="true"');
    expect(oldXml).not.toContain('999');
  });

  it('truncates tool output and reply previews on grapheme boundaries without splitting ZWJ clusters or combining marks', () => {
    const zwj = '👨‍👩‍👧‍👦';
    const longResult = `${'a'.repeat(405)}${zwj}${'x'.repeat(300)}${zwj}${'b'.repeat(405)}`;
    const toolEvent: StoredChatEvent = {
      id: 1,
      event: {
        chatId: '-1001',
        receivedAtMs: 1000,
        timestampSec: 1,
        utcOffsetMin: 480,
        payload: { type: 'tool_call', callId: 'c1', name: 'bash', args: '{}', result: longResult },
      },
    };
    const replyEvents: StoredChatEvent[] = [
      msg(2, '10', 'reply with zwj quote', {
        replyToMessageId: '1',
        replyQuote: [{ type: 'bold', children: [{ type: 'text', text: `${'a'.repeat(96)}${zwj}tail` }] }],
      }),
      msg(3, '11', 'reply with combining mark quote', {
        replyToMessageId: '2',
        replyQuote: [{ type: 'text', text: `${'a'.repeat(99)}e\u0301tail` }],
      }),
    ];

    const xml = segmentsToXml(buildContext([toolEvent, ...replyEvents]).segments);

    expect(xml).not.toMatch(/[\uD800-\uDFFF]/);
    expect(xml).toContain(
      `<result><![CDATA[${'a'.repeat(405)}\n... [truncated ${longResult.length - 810} chars] ...\n${'b'.repeat(405)}]]></result>`,
    );
    expect(xml).not.toContain('\u200D');
    expect(xml).toContain(`<in-reply-to id="1" quoted="true"><b>${'a'.repeat(96)}…</b></in-reply-to>`);
    expect(xml).toContain(`<in-reply-to id="2" quoted="true">${'a'.repeat(99)}…</in-reply-to>`);
  });

  it('closes nested XML tags cleanly when truncating reply previews and preserves XML verbatim within visible limit', () => {
    const nestedBody: RichTextNode[] = [{
      type: 'bold',
      children: [{
        type: 'link',
        href: 'https://example.com/path?a=1&b=2',
        children: [
          { type: 'text', text: 'hello '.repeat(15) },
          { type: 'italic', children: [{ type: 'text', text: 'world '.repeat(5) }] },
        ],
      }],
    }];
    const entityBody: RichTextNode[] = [{
      type: 'bold',
      children: [{ type: 'text', text: `${'a'.repeat(98)}& <more>` }],
    }];
    const boundaryTagBody: RichTextNode[] = [
      { type: 'bold', children: [{ type: 'text', text: 'a'.repeat(100) }] },
      { type: 'link', href: 'https://example.com', children: [{ type: 'text', text: 'overflow' }] },
    ];
    const longHref = `https://example.com/${'segment/'.repeat(15)}`;
    const longAttrsBody: RichTextNode[] = [{
      type: 'link',
      href: longHref,
      children: [{ type: 'text', text: 'short & sweet' }],
    }];
    const hydratedEmojiQuote: RichTextNode[] = [
      { type: 'text', text: 'a'.repeat(95) },
      { type: 'custom_emoji', id: '77', pack: 'Cats & Dogs', fallback: '🐱' },
    ];

    const events: StoredChatEvent[] = [
      msg(1, '1', nestedBody),
      msg(2, '2', 'reply 1', { replyToMessageId: '1' }),
      msg(3, '3', 'reply 2', { replyToMessageId: '1', replyQuote: entityBody }),
      msg(4, '4', 'reply 3', { replyToMessageId: '1', replyQuote: boundaryTagBody }),
      msg(5, '5', 'reply 4', { replyToMessageId: '1', replyQuote: longAttrsBody }),
      msg(6, '6', 'reply 5', { replyToMessageId: '1', replyQuote: hydratedEmojiQuote }),
      msg(7, '7', 'reply missing', { replyToMessageId: '999' }),
      msg(8, '8', 'ext reply', {
        externalReply: {
          origin: { senderName: 'News & Views' },
          mediaType: 'photo',
          quote: [{ type: 'italic', children: [{ type: 'text', text: 'breaking <news>' }] }],
        },
      }),
    ];

    const xml = segmentsToXml(buildContext(events, {
      lookupDescription: (key, kind) =>
        kind === 'custom_emoji' && key === 'emoji:77' ? { altText: 'long cat description' } : null,
    }).segments);

    expect(xml).toContain(
      `<in-reply-to id="1" sender="Alice (@alice)"><b><a href="https://example.com/path?a=1&amp;b=2">${'hello '.repeat(15)}<i>world worl…</i></a></b></in-reply-to>`,
    );
    expect(xml).toContain(
      `<in-reply-to id="1" sender="Alice (@alice)" quoted="true"><b>${'a'.repeat(98)}&amp; …</b></in-reply-to>`,
    );
    expect(xml).toContain(
      `<in-reply-to id="1" sender="Alice (@alice)" quoted="true"><b>${'a'.repeat(100)}</b>…</in-reply-to>`,
    );
    expect(xml).toContain(
      `<in-reply-to id="1" sender="Alice (@alice)" quoted="true"><a href="${longHref}">short &amp; sweet</a></in-reply-to>`,
    );
    expect(xml).toContain(
      `<in-reply-to id="1" sender="Alice (@alice)" quoted="true">${'a'.repeat(95)}<custom-emoji pack="Cats &amp; Dogs">long …</custom-emoji></in-reply-to>`,
    );
    expect(xml).toContain('<in-reply-to id="999"/>');
    expect(xml).toContain(
      '<in-reply-to external="true" sender="News &amp; Views" media="photo"><i>breaking &lt;news&gt;</i></in-reply-to>',
    );
  });

  it('renders all RichTextNode variants including hydrated custom emojis, contact cards, pre lang, and uncached fallbacks', () => {
    const body: RichTextNode[] = [
      { type: 'text', text: 'Hi ' },
      { type: 'mention', uid: 'u42', children: [{ type: 'text', text: '<Alice>' }] },
      { type: 'text', text: ' & ' },
      { type: 'contact', name: 'Carol', phone: '+1234' },
      { type: 'text', text: ' ' },
      { type: 'contact', name: 'Dan', phone: '+5678', uid: 'u9', vcard: 'BEGIN:VCARD' },
      { type: 'text', text: ' ' },
      { type: 'custom_emoji', id: '555', pack: 'Cats & Dogs', fallback: '😎' },
      { type: 'text', text: ' ' },
      { type: 'custom_emoji', id: 'a&b', fallback: '🐱' },
      { type: 'text', text: ' ' },
      { type: 'custom_emoji', id: '999', pack: 'Unknown', fallback: '🔥 & <fallback>' },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'x < y' },
      { type: 'text', text: ' ' },
      { type: 'pre', lang: 'ts', text: 'const ok = a && b;' },
      { type: 'text', text: ' ' },
      { type: 'underline', children: [{ type: 'strike', children: [{ type: 'spoiler', children: [{ type: 'text', text: 'secret' }] }] }] },
      { type: 'blockquote', children: [{ type: 'text', text: 'quote' }] },
    ];

    const res = buildContext([msg(1, '40', body)], {
      lookupDescription: (key, kind) => {
        if (kind !== 'custom_emoji') return null;
        if (key === 'emoji:555') return { altText: 'sunglasses & grin', stickerSetName: 'Ignored Pack' };
        if (key === 'emoji:a&b') return { altText: 'cat <happy>', stickerSetName: 'Kittens & Co' };
        return null;
      },
    });

    const xml = segmentsToXml(res.segments);

    expect(xml).toContain(
      [
        'Hi <mention uid="u42">&lt;Alice&gt;</mention> &amp; <contact name="Carol" phone="+1234"/>',
        '<contact name="Dan" phone="+5678" uid="u9">BEGIN:VCARD</contact>',
        '<custom-emoji pack="Cats &amp; Dogs">sunglasses &amp; grin</custom-emoji>',
        '<custom-emoji pack="Kittens &amp; Co">cat &lt;happy&gt;</custom-emoji>',
        '🔥 &amp; &lt;fallback&gt;',
        '<code>x &lt; y</code>',
        '<pre lang="ts">const ok = a &amp;&amp; b;</pre>',
        '<u><s><spoiler>secret</spoiler></s></u><blockquote>quote</blockquote>',
      ].join(' '),
    );
  });

  it('renders tool_call CDATA escaping, runtime-event task_completed, and service events cleanly', () => {
    const events: StoredChatEvent[] = [
      msg(1, '50', 'pin me & <check>'),
      {
        id: 2,
        event: {
          chatId: '-1001',
          receivedAtMs: 2000,
          timestampSec: 2,
          utcOffsetMin: 0,
          payload: { type: 'tool_call', callId: 'c1', name: 'bash', args: 'echo "a]]>b"', result: 'out]]>end' },
        },
      },
      {
        id: 3,
        event: {
          chatId: '-1001',
          receivedAtMs: 3000,
          timestampSec: 3,
          utcOffsetMin: 0,
          payload: { type: 'tool_call', callId: 'c2', name: 'bash', args: '{}' },
        },
      },
      {
        id: 4,
        event: {
          chatId: '-1001',
          receivedAtMs: 4000,
          timestampSec: 4,
          utcOffsetMin: 0,
          payload: {
            type: 'task_completed',
            taskId: 7,
            taskType: 'shell_execute',
            intention: 'run tests & build',
            finalSummary: 'exit 0 <ok>',
            hasFullOutput: true,
          },
        },
      },
      {
        id: 5,
        event: {
          chatId: '-1001',
          receivedAtMs: 5000,
          timestampSec: 5,
          utcOffsetMin: 0,
          payload: { type: 'service', actor: alice, action: { action: 'members_joined', members: [bob] } },
        },
      },
      {
        id: 6,
        event: {
          chatId: '-1001',
          receivedAtMs: 6000,
          timestampSec: 6,
          utcOffsetMin: 0,
          payload: { type: 'service', actor: alice, action: { action: 'chat_renamed', newTitle: 'First <Title>' } },
        },
      },
      {
        id: 7,
        event: {
          chatId: '-1001',
          receivedAtMs: 7000,
          timestampSec: 7,
          utcOffsetMin: 0,
          payload: { type: 'service', actor: bob, action: { action: 'chat_renamed', newTitle: 'Second & Final' } },
        },
      },
      {
        id: 8,
        event: {
          chatId: '-1001',
          receivedAtMs: 8000,
          timestampSec: 8,
          utcOffsetMin: 0,
          payload: { type: 'service', actor: alice, action: { action: 'message_pinned', messageId: '50' } },
        },
      },
      {
        id: 9,
        event: {
          chatId: '-1001',
          receivedAtMs: 9000,
          timestampSec: 9,
          utcOffsetMin: 0,
          payload: { type: 'service', action: { action: 'message_pinned', messageId: '999' } },
        },
      },
    ];

    const xml = segmentsToXml(buildContext(events).segments);

    expect(xml).toContain('<args><![CDATA[echo "a]]]]><![CDATA[>b"]]></args>');
    expect(xml).toContain('<result><![CDATA[out]]]]><![CDATA[>end]]></result>');
    expect(xml).toContain('<result>[no result — interrupted]</result>');
    expect(xml).toContain([
      '<runtime-event type="task_completed" task-id="7" task-type="shell_execute" t="1970-01-01T00:00:04+00:00">',
      '<intention>run tests &amp; build</intention>',
      '<final-summary>',
      'exit 0 &lt;ok&gt;',
      '</final-summary>',
      '<note>Full output available. Use manage_task(action=&quot;output&quot;) to view.</note>',
      '</runtime-event>',
    ].join('\n'));
    expect(xml).toContain(
      '<event type="members_joined" t="1970-01-01T00:00:05+00:00" actor="Alice (@alice)" members="Bob (@bob)"/>',
    );
    expect(xml).toContain(
      '<event type="chat_renamed" t="1970-01-01T00:00:06+00:00" actor="Alice (@alice)" to="First &lt;Title&gt;"/>',
    );
    expect(xml).toContain(
      '<event type="chat_renamed" t="1970-01-01T00:00:07+00:00" actor="Bob (@bob)" from="First &lt;Title&gt;" to="Second &amp; Final"/>',
    );
    expect(xml).toContain(
      '<event type="message_pinned" t="1970-01-01T00:00:08+00:00" actor="Alice (@alice)" message_id="50">pin me &amp; &lt;check&gt;</event>',
    );
    expect(xml).toContain(
      '<event type="message_pinned" t="1970-01-01T00:00:09+00:00" message_id="999"/>',
    );
  });

  it('folds message_enrich in-place within unfrozen bucket, drops cross-bucket enrich, and renders <link-preview> with image modes', () => {
    const thumb = Buffer.from('preview-thumb').toString('base64');
    const events: StoredChatEvent[] = [
      {
        id: 10,
        event: {
          chatId: '-1001',
          receivedAtMs: 10_000,
          timestampSec: 10,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: '200',
            sender: alice,
            content: [
              { type: 'text', text: 'check ' },
              { type: 'link', href: 'https://b23.tv/abc', children: [{ type: 'text', text: 'https://b23.tv/abc' }] },
            ],
            plainText: 'check https://b23.tv/abc',
            attachments: [],
          },
        },
      },
      {
        id: 11,
        event: {
          chatId: '-1001',
          receivedAtMs: 12_000,
          timestampSec: 12,
          utcOffsetMin: 0,
          payload: {
            type: 'message_enrich',
            messageId: '200',
            linkPreviews: [{
              url: 'https://b23.tv/abc',
              resolvedUrl: 'https://www.bilibili.com/video/BV1test',
              siteName: 'bilibili',
              title: 'Demo Video',
              description: 'Video summary',
              image: { width: 640, height: 400, thumbnailWebp: thumb, fromPlatformWebPage: true },
            }],
          },
        },
      },
    ];

    // Primary hasn't seen id=10 yet (frozenCheckpoints=[5]) -> folds in-place with NO `edited` attribute.
    const primaryRes = buildContext(events, {}, { frozenCheckpoints: [5], emitAfterId: 5 });
    expect(primaryRes.segments).toHaveLength(1);
    const primaryText = primaryRes.segments[0]!.content[0];
    expect(primaryText?.type === 'text' ? primaryText.text : '').toBe([
      '<message id="200" sender="Alice (@alice)" t="1970-01-01T00:00:10+00:00">',
      'check <a href="https://b23.tv/abc">https://b23.tv/abc</a>',
      '<link-preview url="https://b23.tv/abc" resolved-url="https://www.bilibili.com/video/BV1test" site="bilibili" title="Demo Video">',
      'Video summary',
      '<attachment type="photo" size="640x400" file-id="200:lp:0"/>',
      '</link-preview>',
      '</message>',
    ].join('\n'));
    expect(primaryRes.segments[0]!.content[1]).toEqual({
      type: 'image',
      data: Buffer.from('preview-thumb'),
      mimeType: 'image/webp',
    });

    // When imageToText cache has a description, renders <image> text instead of raw thumbnail.
    const textModeRes = buildContext(
      events,
      { lookupDescription: () => ({ altText: 'Cover illustration' }) },
      { frozenCheckpoints: [] },
    );
    expect(textModeRes.segments[0]!.content).toHaveLength(1);
    expect(segmentsToXml(textModeRes.segments)).toContain(
      '<image type="photo" size="640x400" file-id="200:lp:0">Cover illustration</image>',
    );

    // Probe already saw id=10 (frozenCheckpoints=[10]) -> cross-bucket enrich is ignored, prefix stays byte-immutable.
    const probeRes = buildContext(events, {}, { frozenCheckpoints: [10] });
    expect(probeRes.segments).toHaveLength(1);
    expect(segmentsToXml(probeRes.segments)).not.toContain('<link-preview');

    // Historical lookup (renderOldMessagesXml uses frozenCheckpoints=[]) folds enrich cleanly.
    expect(renderOldMessagesXml(events)).toContain('<link-preview url="https://b23.tv/abc"');
  });
});
