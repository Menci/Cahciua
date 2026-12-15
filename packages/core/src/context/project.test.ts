import type { ChatExternalReply, ChatProfile, ChatUser, ContextPass, ContextSegment, ProfileAvatar, RichTextNode, StoredChatEvent } from '@cahciua/contracts';
import { describe, expect, it, vi } from 'vitest';

import { flattenHistory } from './flatten';
import { estimateSegmentsTokens } from './format';
import { pieceToInputPart } from './llm-parts';
import { createUserProfilePass } from './passes/user-profile';
import {
  buildContext,
  buildContextWithImageBudget,
  computeImageDowngradeCount,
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
    case 'math':
    case 'math_block':
      return n.text;
    case 'custom_emoji':
      return n.fallback;
    case 'contact':
      return [n.name, n.phone, n.vcard].filter(Boolean).join(' ');
    case 'hr':
      return '———';
    case 'list':
      return n.items.map(item => richPlainText(item.children)).join('\n');
    case 'table':
      return [
        ...(n.caption ? [richPlainText(n.caption)] : []),
        ...n.rows.map(r => r.cells.map(c => richPlainText(c.children)).join(' | ')),
      ].join('\n');
    case 'details':
      return [richPlainText(n.summary), richPlainText(n.children)].filter(Boolean).join('\n');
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
    attachmentType?: 'photo' | 'sticker';
    stickerSetName?: string;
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
            ? [{
                type: opts.attachmentType ?? 'photo',
                thumbnailWebp: opts.thumbnailWebp,
                ...(opts.stickerSetName ? { stickerSetName: opts.stickerSetName } : {}),
              }]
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
    expect(probe2.segments[1]!.content[0]!.type === 'text' && probe2.segments[1]!.content[0]!.text).toContain('seen original');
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

  it('hydrates custom emojis and animations without double-escaping pack names and preserves native thumbnail buffers', () => {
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
      lookupDescription: key => {
        if (key === 'emoji:555') return { altText: 'sunglasses grin', stickerSetName: 'Cats & Dogs' };
        if (key === 'anim1') return { altText: 'dancing cat' };
        return null;
      },
    });

    const xml = segmentsToXml(res.segments);
    expect(xml).toContain('cool <custom-emoji pack="Cats &amp; Dogs">sunglasses grin</custom-emoji>');
    expect(xml).toContain('<animation type="animation" file-id="30:0">dancing cat</animation>');
    expect(res.segments[2]!.content.find(p => p.type === 'image')).toEqual({
      type: 'image',
      data: rawWebp,
      mimeType: 'image/webp',
    });
    expect(estimateSegmentsTokens([
      { receivedAtMs: 1000, content: [{ type: 'text', text: 'abc' }] },
      { receivedAtMs: 2000, content: [{ type: 'text', text: 'abcd' }, { type: 'image', data: rawWebp, mimeType: 'image/webp' }] },
    ])).toBe(104);
  });

  it('renders inline tool_call events, composes pluggable ContextPass hooks with isolated passState across compaction cursors, and renders old messages', async () => {
    const markerPass: ContextPass = {
      name: 'test-marker',
      afterEvent(stored, state, emit) {
        if (stored.event.payload.type !== 'message') return [];
        const count = ((state.passState.get('msgCount') as number | undefined) ?? 0) + 1;
        state.passState.set('msgCount', count);
        if (!emit) return [];
        return [{
          receivedAtMs: stored.event.receivedAtMs,
          content: [{ type: 'text', text: `<marker count="${count}"/>` }],
        }];
      },
    };
    const passes = [createUserProfilePass({}), markerPass];

    const toolEvent: StoredChatEvent = {
      id: 4,
      event: {
        chatId: '-1001',
        receivedAtMs: 4000,
        timestampSec: 4,
        utcOffsetMin: 480,
        payload: { type: 'tool_call', callId: 'c1', name: 'bash', args: '{"command":"ls"}', result: [{ type: 'text', text: 'ok' }] },
      },
    };

    const events: StoredChatEvent[] = [
      msg(1, '1', 'first', { sender: alice, receivedAtMs: 1000 }),
      msg(2, '2', 'second', { sender: alice, receivedAtMs: 2000 }),
      msg(3, '3', 'hi', { sender: bob, receivedAtMs: 3000 }),
      toolEvent,
    ];

    const fullXml = segmentsToXml(buildContext(events, {}, { passes }).segments);
    expect(fullXml).toContain('<user-profile uid="u1"');
    expect(fullXml).toContain('<marker count="1"/>');
    expect(fullXml).toContain('<marker count="3"/>');
    expect(fullXml).toContain('[Tool Call: bash @ ');

    const deltaXml = segmentsToXml(buildContext(events, {}, {
      frozenCheckpoints: [1],
      emitAfterId: 1,
      excludeSelfActions: true,
      passes,
    }).segments);
    expect(deltaXml).not.toContain('<marker count="1"/>');
    expect(deltaXml).toContain('<marker count="2"/>');
    expect(deltaXml).toContain('<marker count="3"/>');
    expect(deltaXml).not.toContain('[Tool Call:');

    const oldXml = await renderOldMessagesXml([events[0]!, edit(5, '1', 'revised'), del(6, ['1', '999'])]);
    expect(oldXml).toContain('deleted="true"');
    expect(oldXml).not.toContain('999');
    expect(oldXml).not.toContain('<user-profile');
  });

  it('truncates reply previews on grapheme boundaries without splitting ZWJ clusters or combining marks', () => {
    const zwj = '👨‍👩‍👧‍👦';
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

    const xml = segmentsToXml(buildContext(replyEvents).segments);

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
      lookupDescription: key =>
        key === 'emoji:77' ? { altText: 'long cat description' } : null,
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

  it('renders all RichTextNode variants including rich-message blocks, expandable quotes, hydrated custom emojis, contact cards, and pre lang', () => {
    const body: RichTextNode[] = [
      { type: 'text', text: 'Hi ' },
      { type: 'link', href: 'tg://user?id=42', children: [{ type: 'text', text: '<Alice>' }] },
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
      { type: 'blockquote', expandable: true, children: [{ type: 'text', text: 'quote' }] },
      { type: 'text', text: ' ' },
      { type: 'math', text: 'a < b' },
      { type: 'math_block', text: 'E = mc^2' },
      { type: 'mark', children: [{ type: 'text', text: 'hi' }] },
      { type: 'sub', children: [{ type: 'text', text: '2' }] },
      { type: 'sup', children: [{ type: 'text', text: 'n' }] },
      { type: 'heading', level: 2, children: [{ type: 'text', text: 'Section' }] },
      {
        type: 'list',
        ordered: true,
        start: 3,
        items: [
          { checked: true, children: [{ type: 'text', text: 'done' }] },
          { checked: false, children: [{ type: 'text', text: 'todo' }] },
        ],
      },
      {
        type: 'table',
        caption: [{ type: 'text', text: 'Scores' }],
        rows: [
          { cells: [{ header: true, colspan: 2, align: 'center', children: [{ type: 'text', text: 'H' }] }] },
          { cells: [{ children: [{ type: 'text', text: '1' }] }, { children: [] }] },
        ],
      },
      {
        type: 'details',
        open: true,
        summary: [{ type: 'text', text: 'More' }],
        children: [{ type: 'text', text: 'Body' }],
      },
      { type: 'hr' },
      { type: 'footer', children: [{ type: 'text', text: 'Foot' }] },
      { type: 'aside', children: [{ type: 'text', text: 'Note' }] },
    ];

    const res = buildContext([msg(1, '40', body)], {
      lookupDescription: key => {
        if (key === 'emoji:555') return { altText: 'sunglasses & grin', stickerSetName: 'Ignored Pack' };
        if (key === 'emoji:a&b') return { altText: 'cat <happy>', stickerSetName: 'Kittens & Co' };
        return null;
      },
    });

    const xml = segmentsToXml(res.segments);

    expect(xml).toContain(
      [
        'Hi <a href="tg://user?id=42">&lt;Alice&gt;</a> &amp; <contact name="Carol" phone="+1234"/>',
        '<contact name="Dan" phone="+5678" uid="u9">BEGIN:VCARD</contact>',
        '<custom-emoji pack="Cats &amp; Dogs">sunglasses &amp; grin</custom-emoji>',
        '<custom-emoji pack="Kittens &amp; Co">cat &lt;happy&gt;</custom-emoji>',
        '🔥 &amp; &lt;fallback&gt;',
        '<code>x &lt; y</code>',
        '<pre lang="ts">const ok = a &amp;&amp; b;</pre>',
        '<u><s><spoiler>secret</spoiler></s></u><blockquote expandable>quote</blockquote>',
        '<math>a &lt; b</math><math-block>E = mc^2</math-block><mark>hi</mark><sub>2</sub><sup>n</sup><h2>Section</h2>',
      ].join(' '),
    );
    expect(xml).toContain('<ol start="3">\n<li>[x] done</li>\n<li>[ ] todo</li>\n</ol>');
    expect(xml).toContain('<table>\n<caption>Scores</caption>\n<tr><th colspan="2" align="center">H</th></tr>\n<tr><td>1</td><td></td></tr>\n</table>');
    expect(xml).toContain('<details open>\n<summary>More</summary>\nBody\n</details>');
    expect(xml).toContain('<hr><footer>Foot</footer><aside>Note</aside>');
  });

  it('renders unescaped loose tool_call blocks, runtime-event task_completed, and service events cleanly', () => {
    const events: StoredChatEvent[] = [
      msg(1, '50', 'pin me & <check>'),
      {
        id: 2,
        event: {
          chatId: '-1001',
          receivedAtMs: 2000,
          timestampSec: 2,
          utcOffsetMin: 0,
          payload: {
            type: 'tool_call',
            callId: 'c1',
            name: 'read_old_messages',
            args: '{"message_ids":["50"]}',
            result: [{ type: 'text', text: '<message id="50"><b>pin me &amp;</b> ]]>end</message>' }],
          },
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
          payload: { type: 'service', actor: alice, action: { action: 'member_left', member: bob } },
        },
      },
    ];

    const xml = segmentsToXml(buildContext(events).segments);

    expect(xml).toContain([
      '[Tool Call: read_old_messages @ 1970-01-01T00:00:02+00:00]',
      'Args: {"message_ids":["50"]}',
      'Result:',
      '<message id="50"><b>pin me &amp;</b> ]]>end</message>',
      '[/Tool Call: read_old_messages @ 1970-01-01T00:00:02+00:00]',
    ].join('\n'));
    expect(xml).toContain([
      '[Tool Call: bash @ 1970-01-01T00:00:03+00:00]',
      'Args: {}',
      'Result: [no result — interrupted]',
      '[/Tool Call: bash @ 1970-01-01T00:00:03+00:00]',
    ].join('\n'));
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
      '<event type="member_left" t="1970-01-01T00:00:06+00:00" actor="Alice (@alice)" member="Bob (@bob)"/>',
    );
  });

  it('folds message_enrich in-place within unfrozen bucket, emits <link-preview-added> across checkpoints with image budgets, and preserves frozen prefixes', async () => {
    const thumb = Buffer.from('preview-thumb').toString('base64');
    const thumb2 = Buffer.from('preview-thumb-2').toString('base64');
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

    const primaryRes = buildContext(events, {}, { frozenCheckpoints: [5], emitAfterId: 5 });
    expect(primaryRes.segments).toHaveLength(2);
    const primaryText = primaryRes.segments[1]!.content[0];
    expect(primaryText?.type === 'text' ? primaryText.text : '').toBe([
      '<message id="200" sender="Alice (@alice)" t="1970-01-01T00:00:10+00:00">',
      'check <a href="https://b23.tv/abc">https://b23.tv/abc</a>',
      '<link-preview url="https://b23.tv/abc" resolved-url="https://www.bilibili.com/video/BV1test" site="bilibili" title="Demo Video">',
      'Video summary',
      '<attachment type="photo" size="640x400" file-id="200:lp:0"/>',
      '</link-preview>',
      '</message>',
    ].join('\n'));
    expect(primaryRes.segments[1]!.content[1]).toEqual({
      type: 'image',
      data: Buffer.from('preview-thumb'),
      mimeType: 'image/webp',
    });

    const beforeEnrich = buildContext([events[0]!], {}, { frozenCheckpoints: [] });
    const probeRes = buildContext(events, {}, { frozenCheckpoints: [10] });
    expect(probeRes.segments).toHaveLength(3);
    expect(probeRes.segments.slice(0, 2)).toEqual(beforeEnrich.segments);
    const deltaText = probeRes.segments[2]!.content[0];
    expect(deltaText?.type === 'text' ? deltaText.text : '').toBe([
      '<link-preview-added message-id="200" t="1970-01-01T00:00:12+00:00">',
      '<link-preview url="https://b23.tv/abc" resolved-url="https://www.bilibili.com/video/BV1test" site="bilibili" title="Demo Video">',
      'Video summary',
      '<attachment type="photo" size="640x400" file-id="200:lp:0"/>',
      '</link-preview>',
      '</link-preview-added>',
    ].join('\n'));
    expect(probeRes.segments[2]!.content[1]).toEqual({
      type: 'image',
      data: Buffer.from('preview-thumb'),
      mimeType: 'image/webp',
    });

    const budgetedDelta = await buildContextWithImageBudget(events, {}, {
      frozenCheckpoints: [10],
      imageBudget: { maxImagesAllowed: 0, describeImage: async () => 'Late cover art' },
    });
    expect(budgetedDelta.segments[2]!.content).toEqual([{
      type: 'text',
      text: [
        '<link-preview-added message-id="200" t="1970-01-01T00:00:12+00:00">',
        '<link-preview url="https://b23.tv/abc" resolved-url="https://www.bilibili.com/video/BV1test" site="bilibili" title="Demo Video">',
        'Video summary',
        '<image type="photo" size="640x400" file-id="200:lp:0">Late cover art</image>',
        '</link-preview>',
        '</link-preview-added>',
      ].join('\n'),
    }]);

    const eventsWithSecond: StoredChatEvent[] = [
      ...events,
      {
        id: 12,
        event: {
          chatId: '-1001',
          receivedAtMs: 14_000,
          timestampSec: 14,
          utcOffsetMin: 0,
          payload: {
            type: 'message_enrich',
            messageId: '200',
            linkPreviews: [
              { url: 'https://b23.tv/abc', title: 'Demo Video' },
              {
                url: 'https://example.org/second',
                title: 'Second Link',
                image: { width: 320, height: 200, thumbnailWebp: thumb2 },
              },
            ],
          },
        },
      },
    ];
    const probeRes2 = buildContext(eventsWithSecond, {}, { frozenCheckpoints: [10, 11] });
    expect(probeRes2.segments).toHaveLength(4);
    expect(probeRes2.segments.slice(0, 3)).toEqual(probeRes.segments);
    const secondDeltaText = probeRes2.segments[3]!.content[0];
    expect(secondDeltaText?.type === 'text' ? secondDeltaText.text : '').toContain('file-id="200:lp:1"');
    expect(secondDeltaText?.type === 'text' ? secondDeltaText.text : '').not.toContain('Demo Video');

    // Historical lookup (renderOldMessagesXml uses frozenCheckpoints=[]) folds enrich cleanly.
    expect(await renderOldMessagesXml(events)).toContain('<link-preview url="https://b23.tv/abc"');
    const describedOldXml = await renderOldMessagesXml(events, {}, async () => 'Old cover art');
    expect(describedOldXml).toContain('<image type="photo" size="640x400" file-id="200:lp:0">Old cover art</image>');
    expect(describedOldXml).not.toContain('[thumbnail]');
  });

  it('passes replying event id to lookupMessageSnapshot for point-in-time <in-reply-to> and coalesces contiguous text parts in flattenHistory', async () => {
    const lookupCalls: Array<{ messageId: string; beforeEventId?: number }> = [];
    const replyEvent = msg(42, '500', 'good point', { replyToMessageId: '1' });

    const res = buildContext([replyEvent], {
      lookupMessageSnapshot: (messageId, beforeEventId) => {
        lookupCalls.push({ messageId, beforeEventId });
        return {
          sender: alice,
          content: [{ type: 'text', text: beforeEventId !== undefined && beforeEventId < 50 ? 'original pre-edit' : 'future edit' }],
          plainText: beforeEventId !== undefined && beforeEventId < 50 ? 'original pre-edit' : 'future edit',
        };
      },
    });

    expect(lookupCalls).toEqual([{ messageId: '1', beforeEventId: 42 }]);
    expect(segmentsToXml(res.segments)).toContain('<in-reply-to id="1" sender="Alice (@alice)">original pre-edit</in-reply-to>');

    const burst = Array.from({ length: 25 }, (_, i) => msg(i + 1, String(i + 1), `msg ${i + 1}`, {
      ...(i === 12 ? { thumbnailWebp: Buffer.from('img').toString('base64') } : {}),
    }));
    const builtBurst = buildContext(burst);
    const parts = (await flattenHistory(builtBurst.segments, { maxTokens: 100_000, summary: 'prior summary' }))
      .pieces.map(pieceToInputPart);
    expect(parts.map(p => p.kind)).toEqual(['text', 'text', 'image', 'text']);
    expect(parts[0]).toEqual({ kind: 'text', text: '[Conversation summary]\nprior summary' });
    expect(parts[1]!.kind === 'text' && parts[1]!.text).toContain('msg 1');
    expect(parts[1]!.kind === 'text' && parts[1]!.text).toContain('msg 13');
    expect(parts[3]!.kind === 'text' && parts[3]!.text).toContain('msg 14');
    expect(parts[3]!.kind === 'text' && parts[3]!.text).toContain('msg 25');

    // Bucket-bounded coalescing preserves frozen bucket 0 verbatim across Probe turns.
    const probe1Parts = (await flattenHistory(
      buildContext(burst.slice(0, 5), {}, { frozenCheckpoints: [] }).segments,
      { maxTokens: 100_000, summary: 'prior summary' },
    )).pieces.map(pieceToInputPart);
    const probe2Parts = (await flattenHistory(
      buildContext(burst, {}, { frozenCheckpoints: [5] }).segments,
      { maxTokens: 100_000, summary: 'prior summary' },
    )).pieces.map(pieceToInputPart);
    expect(probe1Parts.map(p => p.kind)).toEqual(['text', 'text']);
    expect(probe2Parts.map(p => p.kind)).toEqual(['text', 'text', 'text', 'image', 'text']);
    expect(probe2Parts.slice(0, 2)).toEqual(probe1Parts);
    expect(probe2Parts[2]!.kind === 'text' && probe2Parts[2]!.text).toContain('msg 6');
    expect(probe2Parts[2]!.kind === 'text' && probe2Parts[2]!.text).not.toContain('msg 5');
  });

  it('keeps cross-bucket messages immutable even when (receivedAtMs, id) ordering is non-monotonic in id', () => {
    const outOfOrder: StoredChatEvent[] = [
      {
        id: 11,
        event: {
          chatId: '-1001',
          receivedAtMs: 1_050,
          timestampSec: 1,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: '11',
            sender: alice,
            content: [{ type: 'text', text: 'slow enriched earlier arrival' }],
            plainText: 'slow enriched earlier arrival',
            attachments: [],
          },
        },
      },
      {
        id: 10,
        event: {
          chatId: '-1001',
          receivedAtMs: 1_100,
          timestampSec: 1,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: '10',
            sender: alice,
            content: [{ type: 'text', text: 'already frozen bucket 0' }],
            plainText: 'already frozen bucket 0',
            attachments: [],
          },
        },
      },
      {
        id: 12,
        event: {
          chatId: '-1001',
          receivedAtMs: 1_200,
          timestampSec: 2,
          utcOffsetMin: 0,
          payload: {
            type: 'edit',
            messageId: '10',
            sender: alice,
            content: [{ type: 'text', text: 'edited in bucket 1' }],
            plainText: 'edited in bucket 1',
            attachments: [],
          },
        },
      },
    ];

    const xml = segmentsToXml(buildContext(outOfOrder, {}, { frozenCheckpoints: [10] }).segments);
    expect(xml).toContain('already frozen bucket 0');
    expect(xml).toContain('<message-edited id="10"');
    expect(xml).toContain('edited in bucket 1');
  });

  it('does not mark hasExternalEvents for service events authored by blocked users or the bot', () => {
    const blocked: ChatUser = { id: 'bad1', displayName: 'Spammer', isBot: false };
    const makeService = (id: number, actor?: ChatUser): StoredChatEvent => ({
      id,
      event: {
        chatId: '-1001',
        receivedAtMs: id * 1_000,
        timestampSec: id,
        utcOffsetMin: 0,
        payload: {
          type: 'service',
          ...(actor ? { actor } : {}),
          action: { action: 'members_joined', members: [bob] },
        },
      },
    });
    const params = { botUserId: 'bot1', blockedUserIds: new Set(['bad1']) };

    expect(buildContext([makeService(1, blocked)], params).hasExternalEvents).toBe(false);
    expect(buildContext([makeService(2, bot)], params).hasExternalEvents).toBe(false);
    expect(buildContext([makeService(3, alice)], params).hasExternalEvents).toBe(true);
    expect(buildContext([makeService(4)], params).hasExternalEvents).toBe(true);
  });

  it('enforces maxImagesAllowed (unlimited, 0, N, and Probe hysteresis) across photos and static stickers', async () => {
    const thumbBuf = (label: string) => Buffer.from(label).toString('base64');
    const describe = vi.fn(async ({ buffer, caption }: { buffer: Buffer; caption?: string }) =>
      `desc:${buffer.toString('utf8')}${caption ? `(${caption})` : ''}`);

    const events: StoredChatEvent[] = [
      msg(1, '1', 'first photo', { thumbnailWebp: thumbBuf('img-1') }),
      msg(2, '2', '', { thumbnailWebp: thumbBuf('sticker-2'), attachmentType: 'sticker', stickerSetName: 'Cats' }),
      msg(3, '3', 'third photo', { thumbnailWebp: thumbBuf('img-1') }), // Intentional duplicate of msg 1 bytes to verify slot-indexed downgrading.
      msg(4, '4', 'fourth photo', { thumbnailWebp: thumbBuf('img-4') }),
    ];

    const unlimited = await buildContextWithImageBudget(events, {}, {
      imageBudget: { maxImagesAllowed: undefined, describeImage: describe },
    });
    expect(unlimited.segments.flatMap(s => s.content).filter(p => p.type === 'image')).toHaveLength(4);
    expect(describe).not.toHaveBeenCalled();

    const capped = await buildContextWithImageBudget(events, {}, {
      imageBudget: { maxImagesAllowed: 2, describeImage: describe },
    });
    expect(capped.segments.flatMap(s => s.content).filter(p => p.type === 'image')).toHaveLength(2);
    const cappedXml = segmentsToXml(capped.segments);
    expect(cappedXml).toContain('<image type="photo" file-id="1:0">desc:img-1(first photo)</image>');
    expect(cappedXml).toContain('<sticker type="sticker" pack="Cats" file-id="2:0">desc:sticker-2</sticker>');
    expect(cappedXml).toContain('<attachment type="photo" file-id="3:0"/>');
    expect(cappedXml).toContain('<attachment type="photo" file-id="4:0"/>');
    expect(describe).toHaveBeenCalledTimes(2);

    await expect(buildContextWithImageBudget(events, {}, {
      imageBudget: { maxImagesAllowed: 1 },
    })).rejects.toThrow();

    expect(computeImageDowngradeCount(10, 10, 'batch')).toBe(0);
    expect(computeImageDowngradeCount(11, 10, 'batch')).toBe(6);
    expect(computeImageDowngradeCount(16, 10, 'batch')).toBe(6);
    expect(computeImageDowngradeCount(17, 10, 'batch')).toBe(12);
    expect(computeImageDowngradeCount(2, 1, 'batch')).toBe(1);
    expect(computeImageDowngradeCount(5, 0, 'batch')).toBe(5);
    expect(computeImageDowngradeCount(16, 10, 'headroom')).toBe(11);
  });

  it('integrates ChatProfilePass and UserProfilePass avatars into the unified chronological image budget', async () => {
    const chatAvatarBuf = Buffer.from('chat-avatar-bytes');
    const aliceAvatarBuf = Buffer.from('alice-avatar-bytes');
    const msgPhotoBuf = Buffer.from('msg-photo-bytes');
    const avatars = new Map<string, ProfileAvatar>([
      ['chat-p1', { photoId: 'chat-p1', thumbnailWebp: chatAvatarBuf.toString('base64'), width: 320, height: 320 }],
      ['user-p1', { photoId: 'user-p1', thumbnailWebp: aliceAvatarBuf.toString('base64'), width: 256, height: 256 }],
    ]);
    const initialProfile: ChatProfile = { title: 'Lounge', avatarPhotoId: 'chat-p1' };
    const aliceWithAvatar: ChatUser = { ...alice, avatarPhotoId: 'user-p1' };

    const params = {
      compactCursorMs: 500,
      initialChatProfile: {
        chatId: '-1001',
        profile: initialProfile,
        cursorMs: 500,
        utcOffsetMin: 0,
      },
      lookupAvatar: (id: string) => avatars.get(id) ?? null,
    };
    const events: StoredChatEvent[] = [
      msg(1, '10', 'look at this', { sender: aliceWithAvatar, thumbnailWebp: msgPhotoBuf.toString('base64') }),
    ];

    const describe = vi.fn(async ({ buffer, caption }: { buffer: Buffer; caption?: string }) =>
      `desc:${buffer.toString('utf8')}${caption ? `(${caption})` : ''}`);

    // Total 3 images in chronological order: chat avatar -> user avatar -> message photo.
    const withinBudget = await buildContextWithImageBudget(events, params, {
      imageBudget: { maxImagesAllowed: 3, describeImage: describe },
    });
    expect(withinBudget.segments.flatMap(s => s.content).filter(p => p.type === 'image')).toHaveLength(3);
    expect(describe).not.toHaveBeenCalled();

    // Budget 1 keeps only the newest image (message photo) and downgrades both avatars inline.
    const capped = await buildContextWithImageBudget(events, params, {
      imageBudget: { maxImagesAllowed: 1, describeImage: describe },
    });
    expect(capped.segments.flatMap(s => s.content).filter(p => p.type === 'image')).toHaveLength(1);
    expect(describe).toHaveBeenCalledTimes(2);
    expect(describe).toHaveBeenNthCalledWith(1, { buffer: chatAvatarBuf, caption: 'Chat profile avatar' });
    expect(describe).toHaveBeenNthCalledWith(2, { buffer: aliceAvatarBuf, caption: 'User profile avatar' });
    const cappedXml = segmentsToXml(capped.segments);
    expect(cappedXml).toContain(
      '<image type="photo" size="320x320" file-id="chat-avatar:-1001:chat-p1">desc:chat-avatar-bytes(Chat profile avatar)</image>',
    );
    expect(cappedXml).toContain(
      '<image type="photo" size="256x256" file-id="user-avatar:u1:user-p1">desc:alice-avatar-bytes(User profile avatar)</image>',
    );
    expect(cappedXml).toContain('<attachment type="photo" file-id="10:0"/>');
    expect(cappedXml).not.toContain('[Image description:');

    // Budget 0 downgrades all 3 images (chat avatar, user avatar, message photo).
    describe.mockClear();
    const zeroBudget = await buildContextWithImageBudget(events, params, {
      imageBudget: { maxImagesAllowed: 0, describeImage: describe },
    });
    expect(zeroBudget.segments.flatMap(s => s.content).filter(p => p.type === 'image')).toHaveLength(0);
    expect(describe).toHaveBeenCalledTimes(3);
    const zeroXml = segmentsToXml(zeroBudget.segments);
    expect(zeroXml).toContain('<image type="photo" size="320x320" file-id="chat-avatar:-1001:chat-p1">');
    expect(zeroXml).toContain('<image type="photo" size="256x256" file-id="user-avatar:u1:user-p1">');
    expect(zeroXml).toContain('<image type="photo" file-id="10:0">desc:msg-photo-bytes(look at this)</image>');
  });

  it('falls back to text placeholders for custom ContextPass segments emitting raw image pieces without imageBudget', async () => {
    const avatarBytes = Buffer.from('alice-avatar-webp');
    const avatarSegment: ContextSegment = {
      receivedAtMs: 1000,
      content: [
        { type: 'text', text: '<user-profile id="u1"/>' },
        { type: 'image', data: avatarBytes, mimeType: 'image/webp' },
      ],
    };
    const avatarPass: ContextPass = {
      name: 'raw-avatar-pass',
      beforeEvent(stored, state, emit) {
        if (!emit || stored.event.payload.type !== 'message' || !stored.event.payload.sender) return [];
        if (state.seenUsers.has(stored.event.payload.sender.id)) return [];
        return [avatarSegment];
      },
    };
    const describe = vi.fn(async ({ buffer }: { buffer: Buffer; caption?: string }) =>
      `desc:${buffer.toString('utf8')}`);
    const events: StoredChatEvent[] = [
      msg(1, '1', 'photo message', { thumbnailWebp: Buffer.from('msg-photo').toString('base64') }),
    ];

    const withinBudget = await buildContextWithImageBudget(events, {}, {
      passes: [avatarPass],
      imageBudget: { maxImagesAllowed: 2, describeImage: describe },
    });
    expect(withinBudget.segments.flatMap(s => s.content).filter(p => p.type === 'image')).toHaveLength(2);
    expect(describe).not.toHaveBeenCalled();

    const capped = await buildContextWithImageBudget(events, {}, {
      passes: [avatarPass],
      imageBudget: { maxImagesAllowed: 1, describeImage: describe },
    });
    expect(describe).toHaveBeenCalledTimes(1);
    expect(describe).toHaveBeenCalledWith({ buffer: avatarBytes });
    expect(capped.segments[0]!.content).toEqual([
      { type: 'text', text: '<user-profile id="u1"/>' },
      { type: 'text', text: '[Image description: desc:alice-avatar-webp]' },
    ]);
    expect(capped.segments[1]!.content.filter(p => p.type === 'image')).toHaveLength(1);
    expect(avatarSegment.content[1]).toEqual({ type: 'image', data: avatarBytes, mimeType: 'image/webp' });
  });

  it('renders <agent-message> events with final="true" only when final and emits them as external in warm deltas', () => {
    const events: StoredChatEvent[] = [
      msg(1, '10', 'hey research this'),
      {
        id: 2,
        event: {
          chatId: '-1001',
          receivedAtMs: 2000,
          timestampSec: 2,
          utcOffsetMin: 0,
          payload: {
            type: 'agent_message',
            fromAgentId: 'sa-1',
            messageType: 'update',
            content: 'Checking <docs> & notes',
            final: false,
          },
        },
      },
      {
        id: 3,
        event: {
          chatId: '-1001',
          receivedAtMs: 3000,
          timestampSec: 3,
          utcOffsetMin: 0,
          payload: {
            type: 'agent_message',
            fromAgentId: 'sa-1',
            messageType: 'result',
            content: 'Done: 3 matches found.',
            final: true,
          },
        },
      },
    ];

    const firstPass = buildContext(events.slice(0, 2), {}, { frozenCheckpoints: [1] });
    expect(segmentsToXml(firstPass.segments)).toContain([
      '<agent-message from="sa-1" type="update" t="1970-01-01T00:00:02+00:00">',
      'Checking &lt;docs&gt; &amp; notes',
      '</agent-message>',
    ].join('\n'));

    const delta = buildContext(events, {}, { frozenCheckpoints: [2], emitAfterId: 2, excludeSelfActions: true });
    expect(delta.hasExternalEvents).toBe(true);
    expect(delta.lastFedEventId).toBe(3);
    expect(segmentsToXml(delta.segments)).toBe([
      '<agent-message from="sa-1" type="result" final="true" t="1970-01-01T00:00:03+00:00">',
      'Done: 3 matches found.',
      '</agent-message>',
    ].join('\n'));
  });

  it('exposes file-id, mime, and pack on animated stickers and fallback attachments without thumbnails', () => {
    const events: StoredChatEvent[] = [
      {
        id: 1,
        event: {
          chatId: '-1001',
          receivedAtMs: 1_000,
          timestampSec: 1,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: '11',
            sender: alice,
            content: [],
            plainText: '',
            attachments: [{ type: 'sticker', mimeType: 'image/webp', stickerSetName: 'NoThumbPack' }],
          },
        },
      },
      {
        id: 2,
        event: {
          chatId: '-1001',
          receivedAtMs: 2_000,
          timestampSec: 2,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: '12',
            sender: alice,
            content: [],
            plainText: '',
            attachments: [{ type: 'sticker', mimeType: 'application/x-tgsticker', animationHash: 'h-tgs', stickerSetName: 'DancePack' }],
          },
        },
      },
    ];

    const built = buildContext(events, {
      lookupDescription: key => (key === 'h-tgs' ? { altText: 'cat dancing' } : null),
    });
    const xml = segmentsToXml(built.segments);
    expect(xml).toContain('<attachment type="sticker" mime="image/webp" pack="NoThumbPack" file-id="11:0"/>');
    expect(xml).toContain('<sticker type="sticker" mime="application/x-tgsticker" pack="DancePack" file-id="12:0">cat dancing</sticker>');
  });

  it('folds unfrozen reactions into <message>, emits frozen <reaction-updated> deltas, shares custom-emoji rendering, and renders album attributes', () => {
    const bob = { id: 'u2', displayName: 'Bob', username: 'bob', isBot: false };
    const carol = { id: 'u3', displayName: 'Carol', isBot: false };
    const dave = { id: 'u4', displayName: 'Dave', username: 'dave', isBot: false };
    const blocked = { id: 'bad1', displayName: 'Troll', isBot: false };

    const events: StoredChatEvent[] = [
      {
        id: 1,
        event: {
          chatId: '-1001',
          receivedAtMs: 1_000,
          timestampSec: 1,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: '100',
            sender: alice,
            content: [{ type: 'text', text: 'Photo 1 ' }, { type: 'custom_emoji', id: 'ce-cat', pack: 'CatPack', fallback: '🐱' }],
            plainText: 'Photo 1 🐱',
            attachments: [],
            mediaGroupId: 'grp-42',
            initialReactions: [
              { reaction: { kind: 'emoji', emoji: '👍' }, actor: bob },
              { reaction: { kind: 'emoji', emoji: '👍' }, actor: blocked },
            ],
          },
        },
      },
      {
        id: 2,
        event: {
          chatId: '-1001',
          receivedAtMs: 2_000,
          timestampSec: 2,
          utcOffsetMin: 0,
          payload: {
            type: 'reaction',
            messageId: '100',
            added: [
              { reaction: { kind: 'emoji', emoji: '👍' }, actor: carol },
              { reaction: { kind: 'custom_emoji', customEmoji: { id: 'ce-cat', pack: 'CatPack', fallback: '🐱' } }, actor: dave },
            ],
            removed: [],
          },
        },
      },
      {
        id: 3,
        event: {
          chatId: '-1001',
          receivedAtMs: 3_000,
          timestampSec: 3,
          utcOffsetMin: 0,
          payload: {
            type: 'reaction',
            messageId: '100',
            added: [
              { reaction: { kind: 'custom_emoji', customEmoji: { id: 'ce-cat', pack: 'CatPack', fallback: '🐱' } }, actor: bob },
              { reaction: { kind: 'emoji', emoji: '🔥' }, count: 2 },
            ],
            removed: [
              { reaction: { kind: 'emoji', emoji: '👍' }, actor: bob },
            ],
          },
        },
      },
    ];

    const params = {
      blockedUserIds: new Set(['bad1']),
      lookupDescription: (key: string) => (key === 'emoji:ce-cat' ? { altText: 'cat waving', stickerSetName: 'CatPack' } : null),
    };

    const unfrozen = buildContext(events.slice(0, 2), params, { passes: [] });
    const unfrozenXml = segmentsToXml(unfrozen.segments);
    expect(unfrozenXml).toBe([
      '<message id="100" sender="Alice (@alice)" t="1970-01-01T00:00:01+00:00" album="grp-42">',
      'Photo 1 <custom-emoji pack="CatPack">cat waving</custom-emoji>',
      '<reactions>',
      '<reaction emoji="👍" from="Bob (@bob), Carol"/>',
      '<reaction from="Dave (@dave)"><custom-emoji pack="CatPack">cat waving</custom-emoji></reaction>',
      '</reactions>',
      '</message>',
    ].join('\n'));

    const frozen = buildContext(events, params, { frozenCheckpoints: [2], passes: [] });
    expect(frozen.segments[0]!.content).toEqual(unfrozen.segments[0]!.content);
    expect(frozen.segments[0]!.cacheGroup).toBe(0);
    expect(frozen.segments[1]!.cacheGroup).toBe(1);
    expect(segmentsToXml([frozen.segments[1]!])).toBe([
      '<reaction-updated message-id="100" t="1970-01-01T00:00:03+00:00">',
      '<added from="Bob (@bob)"><custom-emoji pack="CatPack">cat waving</custom-emoji></added>',
      '<added emoji="🔥" count="2"/>',
      '<removed emoji="👍" from="Bob (@bob)"/>',
      '</reaction-updated>',
    ].join('\n'));

    const reactionDelta = buildContext(events, params, { frozenCheckpoints: [2], emitAfterId: 2, passes: [] });
    expect(reactionDelta.hasExternalEvents).toBe(false);

    const cancelledEvents: StoredChatEvent[] = [
      ...events,
      {
        id: 4,
        event: {
          chatId: '-1001',
          receivedAtMs: 4_000,
          timestampSec: 4,
          utcOffsetMin: 0,
          payload: {
            type: 'reaction',
            messageId: '100',
            added: [{ reaction: { kind: 'emoji', emoji: '👍' }, actor: bob }],
            removed: [
              { reaction: { kind: 'custom_emoji', customEmoji: { id: 'ce-cat', pack: 'CatPack', fallback: '🐱' } }, actor: bob },
              { reaction: { kind: 'emoji', emoji: '🔥' }, count: 2 },
            ],
          },
        },
      },
    ];
    const cancelled = buildContext(cancelledEvents, params, { frozenCheckpoints: [2], passes: [] });
    expect(cancelled.segments).toHaveLength(1);
  });

  it('marks hasExternalEvents for external edits but not self-sent or blocked edits', () => {
    const bot = { id: 'bot-1', displayName: 'Bot', isBot: true };
    const blocked = { id: 'bad1', displayName: 'Bad', isBot: false };
    const params = { botUserId: 'bot-1', blockedUserIds: new Set(['bad1']) };
    const makeEdit = (id: number, messageId: string, sender: typeof alice): StoredChatEvent => ({
      id,
      event: {
        chatId: '-1001',
        receivedAtMs: id * 1_000,
        timestampSec: id,
        utcOffsetMin: 0,
        payload: {
          type: 'edit',
          messageId,
          sender,
          content: [{ type: 'text', text: 'edited' }],
          plainText: 'edited',
          attachments: [],
        },
      },
    });

    expect(buildContext([makeEdit(1, '10', alice)], params, { passes: [] }).hasExternalEvents).toBe(true);
    expect(buildContext([makeEdit(2, '11', bot)], params, { passes: [] }).hasExternalEvents).toBe(false);
    expect(buildContext([makeEdit(3, '12', blocked)], params, { passes: [] }).hasExternalEvents).toBe(false);
  });
});
