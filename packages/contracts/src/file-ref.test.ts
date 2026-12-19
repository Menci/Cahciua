import { describe, expect, it } from 'vitest';

import { formatFileRef, parseFileRef } from './file-ref';
import type { FileRef } from './file-ref';

describe('file-ref', () => {
  const cases: readonly { raw: string; ref: FileRef }[] = [
    { raw: '123:0', ref: { kind: 'attachment', messageId: '123', index: 0 } },
    { raw: '456:lp:2', ref: { kind: 'link_preview', messageId: '456', index: 2 } },
    { raw: 'user-avatar:42:987654', ref: { kind: 'user_avatar', userId: '42', photoId: '987654' } },
    { raw: 'chat-avatar:-100123456:555666', ref: { kind: 'chat_avatar', chatId: '-100123456', photoId: '555666' } },
    { raw: 'custom-emoji:5368324170671202286', ref: { kind: 'custom_emoji', customEmojiId: '5368324170671202286' } },
    { raw: 'sticker:cahciua_flower:13', ref: { kind: 'sticker_pack_item', packId: 'cahciua_flower', index: 13 } },
    { raw: 'sticker-pack:cahciua_flower:p2', ref: { kind: 'sticker_pack_sheet', packId: 'cahciua_flower', page: 2 } },
    { raw: 'generated:42', ref: { kind: 'generated_image', id: 42 } },
  ];

  it('round-trips every FileRef variant', () => {
    for (const { raw, ref } of cases) {
      expect(formatFileRef(ref)).toBe(raw);
      expect(parseFileRef(raw)).toEqual(ref);
    }
  });

  it('rejects malformed file references', () => {
    const invalid = [
      '',
      '123',
      ':0',
      '123:-1',
      '123:abc',
      '123:lp:',
      '123:lp:abc',
      '123:other:0',
      'user-avatar::123',
      'user-avatar:123:',
      'user-avatar:123:456:789',
      'chat-avatar:-1001',
      'chat-avatar:-1001:555:666',
      'custom-emoji:',
      'custom-emoji:123:456',
      'sticker:pack:0',
      'sticker::1',
      'sticker-pack:pack:p0',
      'sticker-pack:a:b:p1',
      'sticker-pack::p1',
      'generated:',
      'generated:0',
      'generated:-1',
      'generated:abc',
    ];
    for (const raw of invalid)
      expect(parseFileRef(raw)).toBeNull();
  });
});
