import type { ToolDefinition } from '@cahciua/agent';
import { renderStickerPackListXml, renderVisualXml, renderXmlParts } from '@cahciua/context';
import { formatFileRef } from '@cahciua/contracts';
import type { StickerPackControl } from '@cahciua/contracts';
import * as v from 'valibot';

const DEFAULT_LIST_LIMIT = 10;
const MAX_LIST_LIMIT = 30;

const ManageStickerPackSchema = v.object({
  action: v.pipe(
    v.picklist(['add', 'remove']),
    v.description('`add` syncs, summarizes, and favorites a Telegram sticker pack; `remove` unfavorites it.'),
  ),
  pack_id: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Telegram sticker pack short name (the last URL segment of `t.me/addstickers/<pack_id>`, or `pack-id="..."` in the chatlog).'),
  ),
});

const ListStickerPacksSchema = v.object({
  offset: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.description('Number of favorite packs to skip from the start of the recency-ordered list (default 0).'),
  )),
  limit: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(MAX_LIST_LIMIT),
    v.description(`Maximum number of packs to return (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}).`),
  )),
});

const ViewStickerPackSchema = v.object({
  pack_id: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Telegram sticker pack short name (`pack-id`) to inspect. Works for both favorited and unfavorited packs.'),
  ),
  page: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.description('1-based contact-sheet page number to inspect (default 1). Total pages are shown in `<pack pages="..."/>` and each viewed sheet.'),
  )),
});

export const createStickerPackTools = (stickerPacks: StickerPackControl): ToolDefinition[] => [
  {
    name: 'manage_sticker_pack',
    description: 'Add or remove a Telegram sticker pack from your favorites by its `pack_id` (URL short name).',
    schema: ManageStickerPackSchema,
    meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
    execute: async (input, ctx) => {
      const { action, pack_id } = input as v.InferOutput<typeof ManageStickerPackSchema>;
      const packId = pack_id.trim();
      if (packId.length === 0)
        return { content: JSON.stringify({ error: '`pack_id` must be a non-empty Telegram sticker pack short name.' }) };

      if (action === 'remove') {
        const res = stickerPacks.removeFavorite(packId);
        return {
          content: JSON.stringify({
            ok: true,
            action: 'remove',
            pack_id: packId,
            removed: res.removed,
          }),
        };
      }

      const added = await stickerPacks.addFavorite(packId, ctx.signal);
      return {
        content: JSON.stringify({
          ok: true,
          action: 'add',
          pack_id: added.packId,
          title: added.title,
          stickers: added.stickerCount,
          animated: added.animatedCount,
          pages: added.pageCount,
          summary: added.summary,
          ...(added.alreadyFavorited ? { already_favorited: true } : {}),
        }),
      };
    },
  },
  {
    name: 'list_sticker_packs',
    description: 'List your favorited sticker packs in live recency order with pagination, including sticker counts, page counts, skipped/omitted counts, and overall summaries.',
    schema: ListStickerPacksSchema,
    meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
    execute: input => {
      const { offset, limit } = input as v.InferOutput<typeof ListStickerPacksSchema>;
      const page = stickerPacks.listFavorites(offset ?? 0, limit ?? DEFAULT_LIST_LIMIT);
      return { content: renderStickerPackListXml(page) };
    },
  },
  {
    name: 'view_sticker_pack',
    description: 'Inspect one numbered contact-sheet page of a Telegram sticker pack so you can choose exact `#index` stickers to send via `send_message(sticker_file_id="sticker:<pack_id>:<index>")`.',
    schema: ViewStickerPackSchema,
    meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
    execute: async (input, ctx) => {
      const { pack_id, page } = input as v.InferOutput<typeof ViewStickerPackSchema>;
      const packId = pack_id.trim();
      if (packId.length === 0)
        return { content: JSON.stringify({ error: '`pack_id` must be a non-empty Telegram sticker pack short name.' }) };

      const sheet = await stickerPacks.viewPack(packId, page ?? 1, ctx.signal);
      const xml = renderVisualXml({
        ref: {
          fileId: formatFileRef({ kind: 'sticker_pack_sheet', packId: sheet.packId, page: sheet.page }),
          size: `${sheet.width}x${sheet.height}`,
        },
        status: 'image',
        data: Buffer.from(sheet.imageWebp, 'base64'),
        mimeType: 'image/webp',
        meta: {
          kind: 'sticker_pack',
          packId: sheet.packId,
          title: sheet.title,
          page: sheet.page,
          pageCount: sheet.pageCount,
          stickerNumbers: sheet.stickerNumbers,
        },
      });
      return { content: renderXmlParts(xml) };
    },
  },
];
