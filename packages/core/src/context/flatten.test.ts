import type { StoredChatEvent } from '@cahciua/contracts';
import type { TranscriptItem } from '@cahciua/llm';
import { describe, expect, it, vi } from 'vitest';

import { flattenHistory, transcriptToSegments } from './flatten';
import { renderToolCallPieces } from './format';
import { buildContextWithImageBudget } from './project';

describe('unified tool-call rendering and flat-history pipeline', () => {
  it('renders multimodal tool calls without XML escaping or secondary truncation and integrates with imageBudget', async () => {
    const img1 = Buffer.from('img-one');
    const img2 = Buffer.from('img-two');
    const xmlHtmlPayload = '<message id="10" sender="Alice">\n<b>hi</b> & <a href="https://a.test">link</a>\n</message>';

    const events: StoredChatEvent[] = [
      {
        id: 1,
        event: {
          chatId: '-1001',
          receivedAtMs: 1_000,
          timestampSec: 1,
          utcOffsetMin: 480,
          payload: {
            type: 'tool_call',
            callId: 'c1',
            name: 'read_image',
            args: '{"file_id":"1:0","detail":"high"}',
            result: [{ type: 'image', thumbnailWebp: img1.toString('base64') }],
          },
        },
      },
      {
        id: 2,
        event: {
          chatId: '-1001',
          receivedAtMs: 2_000,
          timestampSec: 2,
          utcOffsetMin: 480,
          payload: {
            type: 'tool_call',
            callId: 'c2',
            name: 'read_old_messages',
            args: '{"message_ids":["10"]}',
            result: [
              { type: 'text', text: xmlHtmlPayload },
              { type: 'image', thumbnailWebp: img2.toString('base64') },
            ],
          },
        },
      },
    ];

    const describeImage = vi.fn(async () => 'first screenshot alt');
    const built = await buildContextWithImageBudget(events, {}, {
      imageBudget: { maxImagesAllowed: 1, describeImage },
    });

    expect(describeImage).toHaveBeenCalledTimes(1);
    expect(describeImage).toHaveBeenCalledWith({ buffer: img1 });

    expect(built.segments[0]!.content).toEqual([{
      type: 'text',
      text: [
        '[Tool Call: read_image @ 1970-01-01T08:00:01+08:00]',
        'Args: {"file_id":"1:0","detail":"high"}',
        'Result:',
        '[Image description: first screenshot alt]',
        '[/Tool Call: read_image @ 1970-01-01T08:00:01+08:00]',
      ].join('\n'),
    }]);

    expect(built.segments[1]!.content).toEqual([
      {
        type: 'text',
        text: [
          '[Tool Call: read_old_messages @ 1970-01-01T08:00:02+08:00]',
          'Args: {"message_ids":["10"]}',
          'Result:',
          xmlHtmlPayload,
        ].join('\n'),
      },
      { type: 'image', data: img2, mimeType: 'image/webp' },
      { type: 'text', text: '[/Tool Call: read_old_messages @ 1970-01-01T08:00:02+08:00]' },
    ]);
  });

  it('projects protocol-neutral TranscriptItems using the same tool-call format, strips duplicate summary, and preserves images', async () => {
    const img = Buffer.from('chart-webp');
    const items: TranscriptItem[] = [
      {
        kind: 'message',
        role: 'user',
        parts: [
          { kind: 'text', text: '[Conversation summary]\nPrior progress' },
          { kind: 'text', text: '<mailbox-message id="1" from="main" to="sa-1" type="task" t="2026-12-15T00:00:00+08:00">Check chart</mailbox-message>' },
        ],
      },
      {
        kind: 'message',
        role: 'assistant',
        parts: [{ kind: 'text', text: 'Reading the chart now.' }],
      },
      {
        kind: 'tool_call',
        callId: 'tc_1',
        name: 'read_image',
        args: '{"path":"/tmp/chart.png"}',
      },
      {
        kind: 'tool_call',
        callId: 'tc_2',
        name: 'bash',
        args: '{"command":"echo <b>hi</b>"}',
      },
      {
        kind: 'tool_result',
        callId: 'tc_1',
        parts: [{ kind: 'image', data: img, mimeType: 'image/webp', detail: 'high' }],
      },
    ];

    const segments = transcriptToSegments(items, { stripLeadingSummary: 'Prior progress' });
    const flattened = await flattenHistory(segments, {
      summary: 'Prior progress',
      trailer: 'Resume task.',
    });

    expect(flattened.keptImages).toBe(1);
    expect(flattened.pieces).toEqual([
      { type: 'text', text: '[Conversation summary]\nPrior progress' },
      {
        type: 'text',
        text: [
          '<mailbox-message id="1" from="main" to="sa-1" type="task" t="2026-12-15T00:00:00+08:00">Check chart</mailbox-message>',
          '[Assistant]\nReading the chart now.\n[/Assistant]',
          '[Tool Call: read_image]\nArgs: {"path":"/tmp/chart.png"}\nResult:',
        ].join('\n'),
      },
      { type: 'image', data: img, mimeType: 'image/webp', detail: 'high' },
      {
        type: 'text',
        text: [
          '[/Tool Call: read_image]',
          '[Tool Call: bash]\nArgs: {"command":"echo <b>hi</b>"}\nResult: [no result — interrupted]\n[/Tool Call: bash]',
        ].join('\n'),
      },
      { type: 'text', text: 'Resume task.' },
    ]);
  });

  it('drops whole oldest segments atomically under maxTokens / maxBytes without orphaning images or tool markers', async () => {
    const imgOld = Buffer.from('old-img');
    const imgNew = Buffer.from('new-img');
    const segments = [
      {
        receivedAtMs: 1_000,
        content: renderToolCallPieces({
          name: 'read_image',
          args: `{"pad":"${'x'.repeat(300)}"}`,
          result: [{ type: 'image', data: imgOld, mimeType: 'image/webp' }],
        }),
      },
      {
        receivedAtMs: 2_000,
        content: renderToolCallPieces({
          name: 'read_image',
          args: '{"file_id":"2:0"}',
          result: [{ type: 'image', data: imgNew, mimeType: 'image/webp' }],
        }),
      },
    ];

    const flattened = await flattenHistory(segments, { maxBytes: 180, trailer: 'ENV' });
    expect(flattened.keptImages).toBe(1);
    expect(flattened.pieces).toEqual([
      { type: 'text', text: '[Tool Call: read_image]\nArgs: {"file_id":"2:0"}\nResult:' },
      { type: 'image', data: imgNew, mimeType: 'image/webp' },
      { type: 'text', text: '[/Tool Call: read_image]' },
      { type: 'text', text: 'ENV' },
    ]);

    const exactTail = await flattenHistory(
      [{ content: [{ type: 'text', text: 'old history text' }] }],
      { maxBytes: 10, trailer: '0123456789' },
    );
    expect(exactTail.pieces).toEqual([{ type: 'text', text: '0123456789' }]);

    const overTail = await flattenHistory(
      [{ content: [{ type: 'text', text: 'old history text' }, { type: 'image', data: imgNew, mimeType: 'image/webp' }] }],
      { maxBytes: 12, trailer: 'abcdefghijklmnopqrstuvwxyz' },
    );
    expect(overTail.pieces).toHaveLength(2);
    expect(overTail.pieces[0]).toEqual({ type: 'image', data: imgNew, mimeType: 'image/webp' });
    expect(overTail.pieces[1]!.type === 'text' && Buffer.byteLength(overTail.pieces[1]!.text, 'utf8')).toBeLessThanOrEqual(12);

    const trailerOnly = await flattenHistory([], { maxBytes: 12, trailer: 'abcdefghijklmnopqrstuvwxyz' });
    expect(trailerOnly.hasHistory).toBe(false);
    expect(trailerOnly.pieces).toHaveLength(1);
    expect(trailerOnly.pieces[0]!.type === 'text' && Buffer.byteLength(trailerOnly.pieces[0]!.text, 'utf8')).toBeLessThanOrEqual(12);
  });

  it('rejects transcripts with orphan tool_result items', () => {
    expect(() => transcriptToSegments([
      { kind: 'tool_result', callId: 'missing_call', parts: [{ kind: 'text', text: 'orphan' }] },
    ])).toThrow('missing_call');
  });
});
