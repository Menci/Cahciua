import type { Logger } from '@guiiai/logg';
import { Api, type TelegramClient } from 'teleproto';
import {
  ChannelInvalidError,
  ChannelPrivateError,
  ChatAdminRequiredError,
  ReactionInvalidError,
} from 'teleproto/errors';

import { getLru, setLru } from './lru';

export class DisallowedReactionError extends Error {
  readonly chatId: string;
  readonly emoji: string;
  readonly allowedEmojis?: readonly string[];

  constructor(
    chatId: string,
    emoji: string,
    message: string,
    allowedEmojis?: readonly string[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DisallowedReactionError';
    this.chatId = chatId;
    this.emoji = emoji;
    if (allowedEmojis) this.allowedEmojis = allowedEmojis;
  }
}

const MAX_CACHED_CHAT_REACTIONS = 256;
const AVAILABLE_REACTIONS_TTL_MS = 30 * 60 * 1000;
const ALLOWED_REACTION_SAMPLE_LIMIT = 15;
const COMMON_STANDARD_REACTIONS = ['👍', '👎', '❤️', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌', '🕊', '🤡'] as const;

type ChatReactionsPolicy =
  | { kind: 'all' }
  | { kind: 'none' }
  | { kind: 'some'; emojis: string[]; canonicalByNormalized: Map<string, string> }
  | { kind: 'unknown' };

const normalizeReactionEmoji = (emoji: string): string => emoji.replace(/\uFE0F/g, '');

const extractChatReactionsPolicy = (result: Pick<Api.messages.ChatFull, 'fullChat'>): ChatReactionsPolicy => {
  const { fullChat } = result;
  if (!(fullChat instanceof Api.ChannelFull) && !(fullChat instanceof Api.ChatFull))
    return { kind: 'unknown' };
  const available = fullChat.availableReactions;
  if (available instanceof Api.ChatReactionsNone) return { kind: 'none' };
  if (available instanceof Api.ChatReactionsAll) return { kind: 'all' };
  if (available instanceof Api.ChatReactionsSome) {
    const emojis: string[] = [];
    const canonicalByNormalized = new Map<string, string>();
    for (const reaction of available.reactions) {
      if (reaction instanceof Api.ReactionEmoji && reaction.emoticon !== '') {
        emojis.push(reaction.emoticon);
        const normalized = normalizeReactionEmoji(reaction.emoticon);
        if (!canonicalByNormalized.has(normalized))
          canonicalByNormalized.set(normalized, reaction.emoticon);
      }
    }
    return { kind: 'some', emojis, canonicalByNormalized };
  }
  return { kind: 'unknown' };
};

const buildDisallowedReactionError = (
  chatId: string,
  emoji: string,
  policy: ChatReactionsPolicy,
  options?: ErrorOptions,
): DisallowedReactionError => {
  if (policy.kind === 'none')
    return new DisallowedReactionError(chatId, emoji, 'Reactions are disabled in this chat.', [], options);
  if (policy.kind === 'some') {
    if (policy.emojis.length === 0) {
      return new DisallowedReactionError(
        chatId,
        emoji,
        'No standard emoji reactions are enabled in this chat.',
        [],
        options,
      );
    }
    const sample = policy.emojis.slice(0, ALLOWED_REACTION_SAMPLE_LIMIT);
    const remaining = policy.emojis.length - sample.length;
    const suffix = remaining > 0 ? ` (and ${remaining} more)` : '';
    return new DisallowedReactionError(
      chatId,
      emoji,
      `Reaction "${emoji}" is not allowed in this chat. Allowed reactions: ${sample.join(' ')}${suffix}.`,
      policy.emojis,
      options,
    );
  }
  return new DisallowedReactionError(
    chatId,
    emoji,
    `Reaction "${emoji}" is not supported as a Telegram reaction in this chat. Try a standard reaction such as ${COMMON_STANDARD_REACTIONS.join(' ')}.`,
    undefined,
    options,
  );
};

export interface BotReactionsDeps {
  readonly client: TelegramClient;
  readonly resolveChatPeer: (chatId: string) => Promise<Api.TypeInputPeer>;
  readonly logger: Logger;
}

export const createBotReactions = (deps: BotReactionsDeps) => {
  const { client, resolveChatPeer, logger: log } = deps;
  const availableReactionsCache = new Map<string, { policy: ChatReactionsPolicy; expiresAt: number }>();

  const getCachedChatReactionsPolicy = (chatId: string): ChatReactionsPolicy | undefined => {
    const cached = getLru(availableReactionsCache, chatId);
    return cached && cached.expiresAt > Date.now() ? cached.policy : undefined;
  };

  const fetchChatReactionsPolicy = async (
    chatId: string,
    peer: Api.TypeInputPeer,
  ): Promise<ChatReactionsPolicy> => {
    const request = peer instanceof Api.InputPeerChannel
      ? new Api.channels.GetFullChannel({ channel: peer })
      : peer instanceof Api.InputPeerChat
        ? new Api.messages.GetFullChat({ chatId: peer.chatId })
        : undefined;
    if (!request) return { kind: 'all' };

    let policy: ChatReactionsPolicy;
    try {
      policy = extractChatReactionsPolicy(await client.invoke(request));
    } catch (error) {
      if (
        error instanceof ChatAdminRequiredError
        || (peer instanceof Api.InputPeerChannel && (error instanceof ChannelPrivateError || error instanceof ChannelInvalidError))
      ) {
        log.withError(error).withFields({ chatId }).debug('Available reactions lookup skipped');
        return { kind: 'unknown' };
      }
      throw error;
    }

    if (policy.kind !== 'unknown')
      setLru(availableReactionsCache, chatId, { policy, expiresAt: Date.now() + AVAILABLE_REACTIONS_TTL_MS }, MAX_CACHED_CHAT_REACTIONS);
    return policy;
  };

  const setMessageReaction = async (chatId: string, messageId: number, emoji: string | undefined): Promise<void> => {
    const peer = await resolveChatPeer(chatId);
    if (!emoji) {
      await client.sendReaction(peer, messageId, []);
      return;
    }

    const cachedPolicy = getCachedChatReactionsPolicy(chatId);
    const policy = cachedPolicy ?? await fetchChatReactionsPolicy(chatId, peer);
    if (policy.kind === 'none')
      throw buildDisallowedReactionError(chatId, emoji, policy);

    let emoticon = emoji;
    if (policy.kind === 'some') {
      const canonical = policy.canonicalByNormalized.get(normalizeReactionEmoji(emoji));
      if (!canonical)
        throw buildDisallowedReactionError(chatId, emoji, policy);
      emoticon = canonical;
    }

    try {
      await client.sendReaction(peer, messageId, [new Api.ReactionEmoji({ emoticon })]);
    } catch (error) {
      if (!(error instanceof ReactionInvalidError)) throw error;
      availableReactionsCache.delete(chatId);
      let fresh: ChatReactionsPolicy = policy;
      if (cachedPolicy) {
        try {
          fresh = await fetchChatReactionsPolicy(chatId, peer);
        } catch (refreshError) {
          log.withError(refreshError).withFields({ chatId }).warn('Failed to refresh available reactions after ReactionInvalidError');
          fresh = { kind: 'unknown' };
        }
      }
      throw buildDisallowedReactionError(chatId, emoji, fresh, { cause: error });
    }
  };

  return { setMessageReaction };
};
