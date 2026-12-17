import type { RichTextNode, StoredChatEvent, SubagentEventRecord } from '@cahciua/contracts';

// Empirically calibrated against v3 historical logs across DeepSeek, MiniMax,
// and OpenAI Decisions (live exact sessions within -9.7%..+1.8%, warm-anchored
// deltas within 0.5%..6.7% across 10..200+ event gaps, and fast cold scans
// within 10%..27% without XML rendering or media_blobs reads).
const ASCII_CHARS_PER_TOKEN = 3.6;
const TOKENS_PER_NON_ASCII_CHAR = 0.72;
const TOKENS_PER_NATIVE_IMAGE = 320;
const TOKENS_PER_DOWNGRADED_IMAGE = 100;

export interface ImageTokenEstimateOptions {
  /** Model image cap (`undefined` means unlimited native images). */
  readonly maxImagesAllowed?: number;
  /** Native images already present in an existing session before this slice. */
  readonly existingImageCount?: number;
}

export interface ChatEventTokenEstimateOptions extends ImageTokenEstimateOptions {
  readonly blockedUserIds?: ReadonlySet<string>;
  readonly botUserId?: string;
  /** Excludes `tool_call` and self-sent `message`/`edit` events (matches warm-session `loadDelta`). */
  readonly excludeSelfGenerated?: boolean;
}

export interface EventTokenCostBreakdown {
  readonly total: number;
  /** Incremental token cost for each input event in order. */
  readonly perEvent: number[];
}

interface TextAccumulator {
  ascii: number;
  nonAscii: number;
}

const addTextCounts = (acc: TextAccumulator, text: string): void => {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) acc.ascii++;
    else acc.nonAscii++;
  }
};

const computeIncrementalImageTokens = (
  newImages: number,
  imagesSeenBefore: number,
  maxImagesAllowed: number | undefined,
): number => {
  if (newImages <= 0) return 0;
  if (maxImagesAllowed === undefined) return newImages * TOKENS_PER_NATIVE_IMAGE;
  const remainingNative = Math.max(0, maxImagesAllowed - imagesSeenBefore);
  const nativeCount = Math.min(newImages, remainingNative);
  const downgradedCount = newImages - nativeCount;
  return nativeCount * TOKENS_PER_NATIVE_IMAGE + downgradedCount * TOKENS_PER_DOWNGRADED_IMAGE;
};

/** Single canonical text+image token scorer shared across every estimation path in the workspace. */
const scoreTokens = (
  text: TextAccumulator,
  newImages = 0,
  imagesSeenBefore = 0,
  maxImagesAllowed?: number,
): number =>
  Math.ceil(text.ascii / ASCII_CHARS_PER_TOKEN + text.nonAscii * TOKENS_PER_NON_ASCII_CHAR)
  + computeIncrementalImageTokens(newImages, imagesSeenBefore, maxImagesAllowed);

/** Fast, BPE-aligned text token estimate separating ASCII and non-ASCII characters. */
export const estimateTextTokens = (text: string): number => {
  if (text.length === 0) return 0;
  const acc: TextAccumulator = { ascii: 0, nonAscii: 0 };
  addTextCounts(acc, text);
  return scoreTokens(acc);
};

const collectUniqueCustomEmojis = (
  nodes: readonly RichTextNode[],
  seenEmojis: Set<string>,
): number => {
  let added = 0;
  for (const node of nodes) {
    if (node.type === 'custom_emoji') {
      if (!seenEmojis.has(node.id)) {
        seenEmojis.add(node.id);
        added++;
      }
      continue;
    }
    if ('children' in node && Array.isArray(node.children))
      added += collectUniqueCustomEmojis(node.children, seenEmojis);
  }
  return added;
};

/**
 * Estimates per-event and total token costs for chat events in a single fast
 * pass without XML rendering or binary media blob reads.
 */
export const measureChatEventTokenCosts = (
  events: readonly StoredChatEvent[],
  options?: ChatEventTokenEstimateOptions,
): EventTokenCostBreakdown => {
  const maxImagesAllowed = options?.maxImagesAllowed;
  const blockedUserIds = options?.blockedUserIds;
  const botUserId = options?.botUserId ?? '';
  const excludeSelfGenerated = options?.excludeSelfGenerated === true;

  const seenAvatars = new Set<string>();
  const seenEmojis = new Set<string>();
  let imagesSeen = options?.existingImageCount ?? 0;

  const perEvent = new Array<number>(events.length);
  let total = 0;

  for (let i = 0; i < events.length; i++) {
    const p = events[i]!.event.payload;
    const text: TextAccumulator = { ascii: 0, nonAscii: 0 };
    let newImages = 0;

    switch (p.type) {
    case 'message':
    case 'edit': {
      const senderId = p.sender?.id;
      const isBlocked = Boolean(senderId && blockedUserIds?.has(senderId));
      const isSelf = (p.type === 'message' && p.isSelfSent === true)
        || (botUserId !== '' && senderId === botUserId);
      if (isBlocked || (excludeSelfGenerated && isSelf)) {
        perEvent[i] = 0;
        continue;
      }

      addTextCounts(text, p.plainText);
      text.ascii += 130;

      if (p.sender?.avatarPhotoId && !seenAvatars.has(p.sender.avatarPhotoId)) {
        seenAvatars.add(p.sender.avatarPhotoId);
        newImages++;
      }
      for (const att of p.attachments) {
        if (att.thumbnailHash) newImages++;
        text.ascii += 75;
      }
      if (p.linkPreviews) {
        for (const lp of p.linkPreviews) {
          if (lp.title) addTextCounts(text, lp.title);
          if (lp.description) addTextCounts(text, lp.description);
          if (lp.image?.thumbnailHash) newImages++;
          text.ascii += 85;
        }
      }
      newImages += collectUniqueCustomEmojis(p.content, seenEmojis);
      break;
    }

    case 'message_enrich':
      if (p.linkPreviews) {
        for (const lp of p.linkPreviews) {
          if (lp.title) addTextCounts(text, lp.title);
          if (lp.description) addTextCounts(text, lp.description);
          if (lp.image?.thumbnailHash) newImages++;
          text.ascii += 85;
        }
      }
      break;

    case 'tool_call':
      if (excludeSelfGenerated) {
        perEvent[i] = 0;
        continue;
      }
      addTextCounts(text, p.args);
      text.ascii += 90;
      if (p.result) {
        for (const part of p.result) {
          if (part.type === 'text') addTextCounts(text, part.text);
          else newImages++;
        }
      }
      break;

    case 'task_completed':
      addTextCounts(text, p.finalSummary);
      if (p.intention) addTextCounts(text, p.intention);
      text.ascii += 85;
      break;

    case 'agent_message':
      addTextCounts(text, p.content);
      text.ascii += 85;
      break;

    case 'chat_profile':
      if (p.profile.avatarPhotoId && !seenAvatars.has(p.profile.avatarPhotoId)) {
        seenAvatars.add(p.profile.avatarPhotoId);
        newImages++;
      }
      if (p.profile.title) addTextCounts(text, p.profile.title);
      if (p.profile.pinnedMessage?.plainText) addTextCounts(text, p.profile.pinnedMessage.plainText);
      text.ascii += 85;
      break;

    case 'reaction':
      text.ascii += 50;
      break;

    case 'service':
    case 'delete':
    case 'sticker_pack_updated':
      text.ascii += 60;
      break;
    }

    const cost = scoreTokens(text, newImages, imagesSeen, maxImagesAllowed);
    imagesSeen += newImages;

    perEvent[i] = cost;
    total += cost;
  }

  return { total, perEvent };
};

/** Fast single-pass token estimate for a sequence of chat events. */
export const estimateChatEventsTokens = (
  events: readonly StoredChatEvent[],
  options?: ChatEventTokenEstimateOptions,
): number => measureChatEventTokenCosts(events, options).total;

/**
 * Estimates per-event and total token costs for subagent timeline events in a
 * single fast pass.
 */
export const measureSubagentEventTokenCosts = (
  events: readonly SubagentEventRecord[],
  options?: ImageTokenEstimateOptions & { readonly excludeSelfGenerated?: boolean },
): EventTokenCostBreakdown => {
  const maxImagesAllowed = options?.maxImagesAllowed;
  const excludeSelfGenerated = options?.excludeSelfGenerated === true;
  let imagesSeen = options?.existingImageCount ?? 0;

  const perEvent = new Array<number>(events.length);
  let total = 0;

  for (let i = 0; i < events.length; i++) {
    const p = events[i]!.payload;
    const text: TextAccumulator = { ascii: 0, nonAscii: 0 };
    let newImages = 0;

    switch (p.type) {
    case 'start':
      text.ascii += 40;
      break;
    case 'instruction':
      addTextCounts(text, p.message);
      text.ascii += 60;
      break;
    case 'status_request':
      if (p.message) addTextCounts(text, p.message);
      text.ascii += 60;
      break;
    case 'task_completed':
      addTextCounts(text, p.finalSummary);
      if (p.intention) addTextCounts(text, p.intention);
      text.ascii += 85;
      break;
    case 'tool_call':
      if (excludeSelfGenerated) {
        perEvent[i] = 0;
        continue;
      }
      addTextCounts(text, p.args);
      text.ascii += 90;
      if (p.result) {
        for (const part of p.result) {
          if (part.type === 'text') addTextCounts(text, part.text);
          else newImages++;
        }
      }
      break;
    case 'assistant':
      if (excludeSelfGenerated) {
        perEvent[i] = 0;
        continue;
      }
      addTextCounts(text, p.text);
      text.ascii += 60;
      break;
    }

    const cost = scoreTokens(text, newImages, imagesSeen, maxImagesAllowed);
    imagesSeen += newImages;

    perEvent[i] = cost;
    total += cost;
  }

  return { total, perEvent };
};

/** Fast single-pass token estimate for a sequence of subagent events. */
export const estimateSubagentEventsTokens = (
  events: readonly SubagentEventRecord[],
  options?: ImageTokenEstimateOptions & { readonly excludeSelfGenerated?: boolean },
): number => measureSubagentEventTokenCosts(events, options).total;
