import type { ToolOutputStore } from '@cahciua/db';
import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

export const READ_TOOL_OUTPUT_TOOL_NAME = 'read_tool_output';
export const MAX_READ_TOOL_OUTPUT_CHARS = 7_500;
// Keep serialized JSON pages comfortably below AGY's 10,163-byte MCP truncation ceiling.
export const MAX_READ_TOOL_OUTPUT_BYTES = 7_500;
const MAX_READ_TOOL_OUTPUT_ENVELOPE_BYTES = 9_000;

export const createReadToolOutputTool = (store: ToolOutputStore): CahciuaTool => createTool({
  name: READ_TOOL_OUTPUT_TOOL_NAME,
  description:
    'Read a character slice of a truncated tool output stored in the database by `output_id`. '
    + `Use \`offset\` and \`limit\` (capped at ${MAX_READ_TOOL_OUTPUT_CHARS} chars / ${MAX_READ_TOOL_OUTPUT_BYTES} UTF-8 bytes per call) to inspect any range losslessly.`,
  schema: v.object({
    output_id: v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.description('The numeric output_id reported in the truncation notice.'),
    ),
    offset: v.optional(v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.description('0-based character offset to start reading from (defaults to 0).'),
    )),
    limit: v.optional(v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.description(`Maximum number of characters to return (defaults to and capped at ${MAX_READ_TOOL_OUTPUT_CHARS}, also bounded to ${MAX_READ_TOOL_OUTPUT_BYTES} UTF-8 bytes).`),
    )),
  }),
  execute: ({ output_id, offset = 0, limit = MAX_READ_TOOL_OUTPUT_CHARS }) => {
    const clampedLimit = Math.min(limit, MAX_READ_TOOL_OUTPUT_CHARS);
    let byteBudget = MAX_READ_TOOL_OUTPUT_BYTES;
    let slice = store.readSlice(output_id, offset, clampedLimit, byteBudget);
    if (!slice) {
      return {
        content: JSON.stringify({ error: `Tool output ${output_id} not found for this chat.` }),
        requiresFollowUp: true,
      };
    }

    const serialize = (s: NonNullable<typeof slice>): string => JSON.stringify({
      output_id: s.id,
      tool_name: s.toolName,
      offset: s.offset,
      next_offset: s.nextOffset,
      total_chars: s.totalChars,
      byte_length: s.byteLength,
      has_more: s.hasMore,
      content: s.content,
    });

    let serialized = serialize(slice);
    // Shrink further if heavy JSON escaping (quotes, backslashes, control chars) expands the envelope.
    while (
      Buffer.byteLength(serialized, 'utf8') > MAX_READ_TOOL_OUTPUT_ENVELOPE_BYTES
      && slice.nextOffset > slice.offset + 1
      && byteBudget > 64
    ) {
      byteBudget = Math.max(64, Math.floor(byteBudget / 2));
      const narrowed = store.readSlice(output_id, offset, clampedLimit, byteBudget);
      if (!narrowed) break;
      slice = narrowed;
      serialized = serialize(slice);
    }

    return {
      content: serialized,
      requiresFollowUp: true,
    };
  },
});
