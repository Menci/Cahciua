import type { ToolOutputStore } from '@cahciua/db';
import type { InputPart } from '@cahciua/llm';

import { READ_TOOL_OUTPUT_TOOL_NAME } from './read-tool-output';
import type { CahciuaTool, ToolResult } from './types';

// Stay strictly below AGY's 10,163-byte MCP CallToolResult middle-truncation threshold
// while keeping a uniform ~2.5-3k token preview budget across ASCII and CJK for both LLM and ACP.
const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 9_000;

const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

const formatTruncationNotice = (
  outputId: number,
  totalChars: number,
  byteLength: number,
  totalLines: number,
): string =>
  `[Output truncated: stored in DB as output_id=${outputId} `
  + `(${totalChars} chars, ${byteLength} bytes, ${totalLines} lines). `
  + `Use ${READ_TOOL_OUTPUT_TOOL_NAME}(output_id=${outputId}, offset=<n>, limit=<m>) to read any range.]`;

const sliceHeadAndTailByBytes = (
  text: string,
  headBudgetBytes: number,
  tailBudgetBytes: number,
): { totalChars: number; head: string; tail: string } => {
  let totalChars = 0;
  let headBytes = 0;
  let headEndIndex = 0;
  let headClosed = headBudgetBytes <= 0;

  const tailQueue: Array<{ index: number; bytes: number }> = [];
  let tailHead = 0;
  let tailBytes = 0;

  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (!headClosed) {
      if (headBytes + segBytes <= headBudgetBytes) {
        headBytes += segBytes;
        headEndIndex = index + segment.length;
      } else {
        headClosed = true;
      }
    }
    if (headClosed && tailBudgetBytes > 0) {
      tailQueue.push({ index, bytes: segBytes });
      tailBytes += segBytes;
      while (tailHead < tailQueue.length && tailBytes > tailBudgetBytes) {
        tailBytes -= tailQueue[tailHead]!.bytes;
        tailHead++;
      }
      if (tailHead > 1024) {
        tailQueue.splice(0, tailHead);
        tailHead = 0;
      }
    }
    totalChars++;
  }

  const head = text.slice(0, headEndIndex);
  const tail = tailHead < tailQueue.length ? text.slice(tailQueue[tailHead]!.index) : '';
  return { totalChars, head, tail };
};

const truncateTextOutput = (
  toolName: string,
  text: string,
  store: ToolOutputStore,
  maxBytes: number,
): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const saved = store.save(toolName, text);
  // Every grapheme is at least 1 UTF-16 code unit, so text.length upper-bounds totalChars in the notice.
  const maxNoticeBytes = Buffer.byteLength(
    formatTruncationNotice(saved.id, text.length, saved.byteLength, saved.totalLines),
    'utf8',
  );
  const contentBudget = Math.max(0, maxBytes - maxNoticeBytes - 4);
  const headBudget = Math.floor(contentBudget * 0.75);
  const tailBudget = contentBudget - headBudget;

  const { totalChars, head, tail } = sliceHeadAndTailByBytes(text, headBudget, tailBudget);
  const notice = formatTruncationNotice(saved.id, totalChars, saved.byteLength, saved.totalLines);
  return [head, notice, tail].filter(Boolean).join('\n\n');
};

const truncateToolResult = (
  toolName: string,
  result: ToolResult,
  store: ToolOutputStore,
  maxBytes: number,
): ToolResult => {
  if (typeof result.content === 'string') {
    const next = truncateTextOutput(toolName, result.content, store, maxBytes);
    return next === result.content ? result : { ...result, content: next };
  }

  let combinedTextBytes = 0;
  let textCount = 0;
  for (const part of result.content) {
    if (part.kind !== 'text') continue;
    combinedTextBytes += Buffer.byteLength(part.text, 'utf8');
    textCount++;
  }
  if (textCount === 0 || combinedTextBytes + Math.max(0, textCount - 1) <= maxBytes)
    return result;

  const combinedText = result.content
    .filter((part): part is Extract<InputPart, { kind: 'text' }> => part.kind === 'text')
    .map(part => part.text)
    .join('\n');
  const truncatedText = truncateTextOutput(toolName, combinedText, store, maxBytes);
  const nextParts: InputPart[] = [
    { kind: 'text', text: truncatedText },
    ...result.content.filter(part => part.kind !== 'text'),
  ];
  return { ...result, content: nextParts };
};

export const wrapToolWithOutputTruncation = (
  tool: CahciuaTool,
  store: ToolOutputStore,
  maxBytes = DEFAULT_MAX_TOOL_OUTPUT_BYTES,
): CahciuaTool => {
  if (tool.name === READ_TOOL_OUTPUT_TOOL_NAME) return tool;
  return {
    ...tool,
    execute: input => {
      const outcome = tool.execute(input);
      if (outcome instanceof Promise)
        return outcome.then(resolved => truncateToolResult(tool.name, resolved, store, maxBytes));
      return truncateToolResult(tool.name, outcome, store, maxBytes);
    },
  };
};
