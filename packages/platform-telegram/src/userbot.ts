import type { ChatUserRole, RichTextNode } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api, TelegramClient } from 'teleproto';
import {
  FileReferenceExpiredError,
  MessageIdInvalidError,
  MsgIdInvalidError,
} from 'teleproto/errors';
import { DeletedMessage, EditedMessage, NewMessage, Raw } from 'teleproto/events';
import type { DeletedMessageEvent } from 'teleproto/events';
import type { StringSession } from 'teleproto/sessions';

import { getLru, setLru } from './lru';
import type {
  Attachment,
  TelegramMessage,
  TelegramMessageDelete,
  TelegramMessageEdit,
  TelegramReactionUpdate,
  TelegramWebPage,
} from './message';
import {
  convertMessageContent,
  convertWebPage,
  extractMessageMediaHandles,
  extractTelegramReactions,
  fromTeleprotoDelete,
  fromTeleprotoEdit,
  fromTeleprotoMessage,
  peerIdString,
} from './message/teleproto';
import type { TeleprotoEntityMap } from './message/teleproto';
import { createReactionTracker } from './reaction-tracker';
import { isInaccessibleChatError } from './telegram-errors';
import { createTeleprotoLogger } from './teleproto-logger';
import { isTypingLikeAction } from './typing-action';

export interface ChannelAdminEntry {
  userId: string;
  role: ChatUserRole;
  tag?: string;
}

export type ParticipantUpdateEvent =
  | {
    kind: 'participant';
    chatId: string;
    userId: string;
    role?: ChatUserRole;
    tag?: string;
    removed: boolean;
  }
  | {
    kind: 'tag';
    chatId: string;
    userId: string;
    tag?: string;
  };

const extractChannelAdmins = (
  participants: readonly Api.TypeChannelParticipant[],
): ChannelAdminEntry[] => {
  const admins: ChannelAdminEntry[] = [];
  for (const participant of participants) {
    if (participant instanceof Api.ChannelParticipantCreator) {
      admins.push({
        userId: String(participant.userId),
        role: 'creator',
        ...(participant.rank ? { tag: participant.rank } : {}),
      });
    } else if (participant instanceof Api.ChannelParticipantAdmin) {
      admins.push({
        userId: String(participant.userId),
        role: 'admin',
        ...(participant.rank ? { tag: participant.rank } : {}),
      });
    }
  }
  return admins;
};

const classifyParticipant = (
  chatId: string,
  userId: string,
  next: Api.TypeChannelParticipant | Api.TypeChatParticipant | undefined,
): ParticipantUpdateEvent => {
  if (!next || next instanceof Api.ChannelParticipantLeft || next instanceof Api.ChannelParticipantBanned)
    return { kind: 'participant', chatId, userId, removed: true };
  const role: ChatUserRole | undefined =
    next instanceof Api.ChannelParticipantCreator || next instanceof Api.ChatParticipantCreator
      ? 'creator'
      : next instanceof Api.ChannelParticipantAdmin || next instanceof Api.ChatParticipantAdmin
        ? 'admin'
        : undefined;
  return {
    kind: 'participant',
    chatId,
    userId,
    ...(role ? { role } : {}),
    ...(next.rank ? { tag: next.rank } : {}),
    removed: false,
  };
};

const fromTeleprotoParticipantUpdate = (
  update: Api.TypeUpdate,
): ParticipantUpdateEvent | null => {
  if (update instanceof Api.UpdateChannelParticipant)
    return classifyParticipant(`-100${update.channelId}`, String(update.userId), update.newParticipant);
  if (update instanceof Api.UpdateChatParticipant)
    return classifyParticipant(`-${update.chatId}`, String(update.userId), update.newParticipant);
  if (update instanceof Api.UpdateChatParticipantRank) {
    return {
      kind: 'tag',
      chatId: `-${update.chatId}`,
      userId: String(update.userId),
      ...(update.rank ? { tag: update.rank } : {}),
    };
  }
  return null;
};

export interface PinnedUpdateEvent {
  chatId: string;
  pinned: boolean;
  messageIds: number[];
}

export interface TelegramChatProfile {
  title?: string;
  avatarPhotoId?: string;
  pinnedMessageId?: number;
  pinnedMessage?: TelegramMessage;
  groupStickerPackId?: string;
}

export interface FetchChatProfileOptions {
  readonly includePinnedMessage?: boolean;
}

const shouldCacheUserEntity = (entity: unknown): entity is Api.User =>
  entity instanceof Api.User && !entity.min && (entity.self === true || entity.accessHash != null);

const toInputUser = (entity: Api.User): Api.TypeInputUser | undefined => {
  if (entity.self === true) return new Api.InputUserSelf();
  if (entity.accessHash != null)
    return new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash });
  return undefined;
};

const fromTeleprotoPinnedUpdate = (
  update: Api.TypeUpdate,
): PinnedUpdateEvent | null => {
  if (update instanceof Api.UpdatePinnedChannelMessages) {
    return {
      chatId: `-100${update.channelId}`,
      pinned: update.pinned === true,
      messageIds: [...update.messages],
    };
  }
  if (update instanceof Api.UpdatePinnedMessages) {
    const chatId = peerIdString(update.peer);
    if (!chatId) return null;
    return {
      chatId,
      pinned: update.pinned === true,
      messageIds: [...update.messages],
    };
  }
  return null;
};

const extractChatProfile = (
  result: Api.messages.ChatFull,
): { title?: string; avatarPhotoId?: string; pinnedMessageId?: number; groupStickerPackId?: string } | null => {
  const fullChat = result.fullChat;
  if (!(fullChat instanceof Api.ChannelFull) && !(fullChat instanceof Api.ChatFull))
    return null;

  const chatEntity = result.chats.find(
    (chat): chat is Api.Channel | Api.Chat =>
      (chat instanceof Api.Channel || chat instanceof Api.Chat) && chat.id.eq(fullChat.id),
  );
  const title = chatEntity && chatEntity.title !== '' ? chatEntity.title : undefined;
  const avatarPhotoId = fullChat.chatPhoto instanceof Api.Photo
    ? String(fullChat.chatPhoto.id)
    : (chatEntity?.photo instanceof Api.ChatPhoto ? String(chatEntity.photo.photoId) : undefined);
  const pinnedMessageId = fullChat.pinnedMsgId != null && fullChat.pinnedMsgId > 0
    ? fullChat.pinnedMsgId
    : undefined;
  const groupStickerPackId = fullChat instanceof Api.ChannelFull
    && fullChat.stickerset instanceof Api.StickerSet
    && fullChat.stickerset.shortName !== ''
    ? fullChat.stickerset.shortName
    : undefined;

  return {
    ...(title !== undefined ? { title } : {}),
    ...(avatarPhotoId !== undefined ? { avatarPhotoId } : {}),
    ...(pinnedMessageId !== undefined ? { pinnedMessageId } : {}),
    ...(groupStickerPackId !== undefined ? { groupStickerPackId } : {}),
  };
};

const isTruncatedRichMessage = (message: Api.Message | Api.MessageService): message is Api.Message =>
  message instanceof Api.Message
  && message.richMessage instanceof Api.RichMessage
  && message.richMessage.part === true;

const ensureFullRichMessage = async (message: Api.Message | Api.MessageService): Promise<void> => {
  if (isTruncatedRichMessage(message))
    await message.fetchRichMessage();
};

export {
  ensureFullRichMessage as ensureFullRichMessageForTesting,
  extractChannelAdmins as extractChannelAdminsForTesting,
  extractChatProfile as extractChatProfileForTesting,
  fromTeleprotoParticipantUpdate as fromTeleprotoParticipantUpdateForTesting,
  fromTeleprotoPinnedUpdate as fromTeleprotoPinnedUpdateForTesting,
  shouldCacheUserEntity as shouldCacheUserEntityForTesting,
  toInputUser as toInputUserForTesting,
};

export interface UserbotOptions {
  apiId: number;
  apiHash: string;
  session: StringSession;
}

export interface TypingEvent {
  chatId: string;
  userId: string;
  isBot?: boolean;
}

export interface DownloadChatProfilePhotoOptions {
  photoId: string;
  signal?: AbortSignal;
}

export interface DownloadUserProfilePhotoOptions extends DownloadChatProfilePhotoOptions {
  accessHash?: string;
}
export interface RichMessageContent {
  text: string;
  richContent: RichTextNode[];
  attachments?: Attachment[];
}

export interface UserbotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onMessage: (handler: (msg: TelegramMessage) => void) => void;
  onMessageEdit: (handler: (edit: TelegramMessageEdit) => void) => void;
  onMessageDelete: (handler: (del: TelegramMessageDelete) => void) => void;
  onTyping: (handler: (event: TypingEvent) => void) => void;
  onReactionUpdate: (handler: (update: TelegramReactionUpdate) => void) => void;
  onWebPageUpdate: (handler: (webPage: TelegramWebPage) => void) => void;
  onParticipantUpdate: (handler: (event: ParticipantUpdateEvent) => void) => void;
  onPinnedUpdate: (handler: (event: PinnedUpdateEvent) => void) => void;
  onChannelUpdate: (handler: (chatId: string) => void) => void;
  /** Messages with `afterId < id <= throughId`, oldest first, without metadata resolution. */
  fetchMessageRange(chatId: string, afterId: number, throughId: number): Promise<TelegramMessage[]>;
  fetchMessage: (chatId: string, messageId: number) => Promise<TelegramMessage | undefined>;
  fetchRichMessageContent: (chatId: string, messageId: number) => Promise<RichMessageContent | undefined>;
  fetchLatestPinnedMessage: (chatId: string) => Promise<TelegramMessage | undefined>;
  fetchChatProfile: (chatId: string, options?: FetchChatProfileOptions) => Promise<TelegramChatProfile | null>;
  /** Latest message id per dialog, as listed when the client started. */
  dialogTopMessageIds(): ReadonlyMap<string, number>;
  fetchChannelAdmins: (chatId: string) => Promise<ChannelAdminEntry[] | null>;
  cacheUserEntity: (entity: unknown) => void;
  getCachedUser: (userId: string) => Api.User | undefined;
  cacheUserPhoto: (userId: string, photo: Api.Photo) => void;
  cacheChatPhoto: (photo: Api.Photo) => void;
  downloadMessageMedia(chatId: string, messageId: number, attachmentIndex?: number, signal?: AbortSignal): Promise<Buffer | undefined>;
  downloadWebPagePhoto(chatId: string, messageId: number, webPageId?: string, signal?: AbortSignal): Promise<Buffer | undefined>;
  downloadUserProfilePhoto: (userId: string, options: DownloadUserProfilePhotoOptions) => Promise<Buffer | undefined>;
  downloadChatProfilePhoto: (chatId: string, options: DownloadChatProfilePhotoOptions) => Promise<Buffer | undefined>;
  setTypingPolling(chatId: string, active: boolean): void;
  raw(): TelegramClient;
}

export const createUserbotClient = (options: UserbotOptions, logger: Logger): UserbotClient => {
  const log = logger.withContext('telegram:userbot');
  const client = new TelegramClient(options.session, options.apiId, options.apiHash, {
    connectionRetries: 3,
    catchUp: false,
    baseLogger: createTeleprotoLogger(log),
  });
  const createChannel = <T>(name: string) => {
    const handlers: Array<(event: T) => void> = [];
    return {
      on: (handler: (event: T) => void) => { handlers.push(handler); },
      emit: (event: T) => {
        for (const handler of handlers) {
          try { handler(event); } catch (error) { log.withError(error).error(`${name} handler error`); }
        }
      },
    };
  };
  const messageBus = createChannel<TelegramMessage>('userbot:message');
  const editBus = createChannel<TelegramMessageEdit>('userbot:edit');
  const deleteBus = createChannel<TelegramMessageDelete>('userbot:delete');
  const typingBus = createChannel<TypingEvent>('userbot:typing');
  const reactionBus = createChannel<TelegramReactionUpdate>('userbot:reaction');
  const webPageBus = createChannel<TelegramWebPage>('userbot:webpage');
  const participantBus = createChannel<ParticipantUpdateEvent>('userbot:participant');
  const pinnedBus = createChannel<PinnedUpdateEvent>('userbot:pinned');
  const channelUpdateBus = createChannel<string>('userbot:channel');

  const reactionTracker = createReactionTracker();
  const ONLINE_STATUS_INTERVAL_MS = 50_000;
  const activeTypingChats = new Set<string>();
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let lastOnlineSentAtMs = 0;

  const WEB_PAGE_PHOTO_TTL_MS = 120_000;
  const MAX_WEB_PAGE_PHOTOS = 512;
  const webPagePhotos = new Map<string, { photo: Api.Photo; expiresAt: number }>();

  const MAX_CACHED_USERS = 2048;
  const recentUsers = new Map<string, Api.User>();
  const MAX_KNOWN_USERS_IS_BOT = 4096;
  const knownUserIsBot = new Map<string, boolean>();
  const CHAT_PHOTO_TTL_MS = 10 * 60 * 1_000;
  const MAX_CACHED_CHAT_PHOTOS = 512;
  const recentChatPhotos = new Map<string, { photo: Api.Photo; expiresAt: number }>();
  const USER_PHOTO_TTL_MS = 10 * 60 * 1_000;
  const MAX_CACHED_USER_PHOTOS = 1024;
  const recentUserPhotos = new Map<string, { photo: Api.Photo; expiresAt: number }>();
  const MESSAGE_MEDIA_TTL_MS = 5 * 60 * 1_000;
  const MAX_CACHED_MESSAGE_MEDIA = 256;
  const recentMessageMedia = new Map<string, { handles: readonly Api.TypeMessageMedia[]; expiresAt: number }>();

  const userPhotoKey = (userId: string, photoId: string): string => `${userId}:${photoId}`;
  const messageMediaKey = (chatId: string, messageId: number): string => `${chatId}:${messageId}`;

  const cacheUserEntity = (entity: unknown): void => {
    if (!(entity instanceof Api.User)) return;
    const id = String(entity.id);
    setLru(knownUserIsBot, id, entity.bot === true, MAX_KNOWN_USERS_IS_BOT);
    if (shouldCacheUserEntity(entity))
      setLru(recentUsers, id, entity, MAX_CACHED_USERS);
  };

  const getCachedUser = (userId: string): Api.User | undefined =>
    getLru(recentUsers, userId);

  const cacheUserPhoto = (userId: string, photo: Api.Photo): void => {
    const now = Date.now();
    for (const [key, entry] of recentUserPhotos) {
      if (entry.expiresAt <= now) recentUserPhotos.delete(key);
    }
    setLru(
      recentUserPhotos,
      userPhotoKey(userId, String(photo.id)),
      { photo, expiresAt: now + USER_PHOTO_TTL_MS },
      MAX_CACHED_USER_PHOTOS,
    );
  };

  const cacheChatPhoto = (photo: Api.Photo): void => {
    const now = Date.now();
    for (const [key, entry] of recentChatPhotos) {
      if (entry.expiresAt <= now) recentChatPhotos.delete(key);
    }
    setLru(
      recentChatPhotos,
      String(photo.id),
      { photo, expiresAt: now + CHAT_PHOTO_TTL_MS },
      MAX_CACHED_CHAT_PHOTOS,
    );
  };

  const cacheMessageChatPhoto = (message: Api.Message | Api.MessageService): void => {
    if (
      message instanceof Api.MessageService
      && message.action instanceof Api.MessageActionChatEditPhoto
      && message.action.photo instanceof Api.Photo
    ) {
      cacheChatPhoto(message.action.photo);
    }
  };

  const cacheMessageUsers = (
    message: Api.Message | Api.MessageService,
    entities?: ReadonlyMap<string, unknown>,
  ): void => {
    cacheUserEntity(message.sender);
    if (entities) {
      for (const entity of entities.values()) cacheUserEntity(entity);
    }
    if (message._entities) {
      for (const entity of message._entities.values()) cacheUserEntity(entity);
    }
  };

  const cacheWebPagePhoto = (webpage: Api.TypeWebPage): void => {
    if (!(webpage instanceof Api.WebPage) || !(webpage.photo instanceof Api.Photo))
      return;
    const now = Date.now();
    for (const [id, entry] of webPagePhotos) {
      if (entry.expiresAt <= now) webPagePhotos.delete(id);
    }
    setLru(
      webPagePhotos,
      String(webpage.id),
      { photo: webpage.photo, expiresAt: now + WEB_PAGE_PHOTO_TTL_MS },
      MAX_WEB_PAGE_PHOTOS,
    );
  };

  const cacheMessageWebPagePhoto = (message: Api.Message | Api.MessageService): void => {
    if (message instanceof Api.Message && message.media instanceof Api.MessageMediaWebPage)
      cacheWebPagePhoto(message.media.webpage);
  };

  const cacheMessageMediaHandles = (message: Api.Message | Api.MessageService): void => {
    if (!(message instanceof Api.Message)) return;
    const chatId = peerIdString(message.peerId);
    if (!chatId) return;
    const handles = extractMessageMediaHandles(message);
    if (handles.length === 0) return;
    const now = Date.now();
    for (const [key, entry] of recentMessageMedia) {
      if (entry.expiresAt <= now) recentMessageMedia.delete(key);
    }
    setLru(
      recentMessageMedia,
      messageMediaKey(chatId, message.id),
      { handles, expiresAt: now + MESSAGE_MEDIA_TTL_MS },
      MAX_CACHED_MESSAGE_MEDIA,
    );
  };

  const adaptCachedMessage = (
    message: Api.Message | Api.MessageService,
    entities?: ReadonlyMap<string, unknown>,
  ): TelegramMessage | null => {
    cacheMessageWebPagePhoto(message);
    cacheMessageChatPhoto(message);
    cacheMessageMediaHandles(message);
    cacheMessageUsers(message, entities);
    const adapted = fromTeleprotoMessage(message, entities);
    if (adapted?.initialReactions)
      reactionTracker.seed(adapted.chatId, adapted.messageId, adapted.initialReactions);
    return adapted;
  };

  const resolveIsBot = (userId: string, entities?: TeleprotoEntityMap): boolean | undefined => {
    const entity = entities?.get(userId);
    if (entity instanceof Api.User) return entity.bot === true;
    return getLru(knownUserIsBot, userId);
  };

  const cacheUpdateEntities = (update: Api.TypeUpdate): TeleprotoEntityMap | undefined => {
    const updateEntities = (update as { _entities?: TeleprotoEntityMap })._entities;
    if (updateEntities) {
      for (const entity of updateEntities.values()) cacheUserEntity(entity);
    }
    return updateEntities;
  };

  const registerHandlers = () => {
    client.addEventHandler(event => {
      const raw = event.message;
      if (!raw) return;
      const message = adaptCachedMessage(raw, event._entities);
      if (message) messageBus.emit(message);
    }, new NewMessage({}));

    client.addEventHandler(event => {
      const raw = event.message;
      if (!raw) return;
      cacheMessageWebPagePhoto(raw);
      cacheMessageMediaHandles(raw);
      cacheMessageUsers(raw, event._entities);
      const edit = fromTeleprotoEdit(raw, event._entities);
      if (edit) editBus.emit(edit);
    }, new EditedMessage({}));

    client.addEventHandler((event: DeletedMessageEvent) => {
      const update = event.originalUpdate;
      if (!(update instanceof Api.UpdateDeleteChannelMessages)) return;
      deleteBus.emit(fromTeleprotoDelete(`-100${update.channelId}`, event.deletedIds));
    }, new DeletedMessage({}));

    client.addEventHandler((update: Api.TypeUpdate) => {
      if (!(update instanceof Api.UpdateChannelUserTyping) && !(update instanceof Api.UpdateChatUserTyping))
        return;
      const updateEntities = cacheUpdateEntities(update);
      if (!(update.fromId instanceof Api.PeerUser) || !isTypingLikeAction(update.action))
        return;
      const chatId = update instanceof Api.UpdateChannelUserTyping
        ? `-100${update.channelId}`
        : `-${update.chatId}`;
      const userId = String(update.fromId.userId);
      const isBot = resolveIsBot(userId, updateEntities);
      typingBus.emit({ chatId, userId, ...(isBot !== undefined ? { isBot } : {}) });
    }, new Raw({ types: [Api.UpdateChannelUserTyping, Api.UpdateChatUserTyping] }));

    client.addEventHandler((update: Api.TypeUpdate) => {
      if (!(update instanceof Api.UpdateMessageReactions)) return;
      const updateEntities = cacheUpdateEntities(update);
      const chatId = peerIdString(update.peer)!;
      const entries = extractTelegramReactions(update.reactions, updateEntities, recentUsers);
      const diff = reactionTracker.applyUpdate(chatId, update.msgId, entries);
      if (!diff) return;
      reactionBus.emit({
        chatId,
        messageId: update.msgId,
        added: diff.added,
        removed: diff.removed,
      });
    }, new Raw({ types: [Api.UpdateMessageReactions] }));

    client.addEventHandler((update: Api.TypeUpdate) => {
      if (!(update instanceof Api.UpdateChannelWebPage) && !(update instanceof Api.UpdateWebPage))
        return;
      cacheWebPagePhoto(update.webpage);
      const webPage = convertWebPage(update.webpage);
      if (webPage) webPageBus.emit(webPage);
    }, new Raw({ types: [Api.UpdateChannelWebPage, Api.UpdateWebPage] }));

    client.addEventHandler((update: Api.TypeUpdate) => {
      const converted = fromTeleprotoParticipantUpdate(update);
      if (converted) participantBus.emit(converted);
    }, new Raw({ types: [Api.UpdateChannelParticipant, Api.UpdateChatParticipant, Api.UpdateChatParticipantRank] }));

    client.addEventHandler((update: Api.TypeUpdate) => {
      const converted = fromTeleprotoPinnedUpdate(update);
      if (converted) pinnedBus.emit(converted);
    }, new Raw({ types: [Api.UpdatePinnedChannelMessages, Api.UpdatePinnedMessages] }));

    client.addEventHandler((update: Api.TypeUpdate) => {
      if (update instanceof Api.UpdateChannel)
        channelUpdateBus.emit(`-100${update.channelId.toString()}`);
    }, new Raw({ types: [Api.UpdateChannel] }));
  };

  const topMessageIds = new Map<string, number>();

  const start = async () => {
    log.log('Connecting...');
    await client.connect();
    if (!(await client.isUserAuthorized()))
      throw new Error('Userbot session is not authorized. Run `pnpm login` first.');
    const me = await client.getMe();
    log.withFields({ id: String(me.id), username: me.username }).log('Authenticated');
    registerHandlers();
    // Listing dialogs warms the entity cache and records where each chat stood
    // when live updates began. Dialogs are ordered by recent activity, so any
    // chat that moved while we were offline is within this page.
    const dialogs = await client.getDialogs({ limit: 500 });
    for (const dialog of dialogs) {
      cacheUserEntity(dialog.entity);
      if (dialog.id != null && dialog.message) topMessageIds.set(dialog.id.toString(), dialog.message.id);
    }
  };

  const clearStatusTimer = (): void => {
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = undefined;
    }
  };

  const sendOnlineStatus = (): void => {
    lastOnlineSentAtMs = Date.now();
    void client.invoke(new Api.account.UpdateStatus({ offline: false })).catch(error => {
      log.withError(error).debug('account.UpdateStatus failed');
    });
  };

  const scheduleStatusHeartbeat = (): void => {
    if (statusTimer) return;
    const remaining = ONLINE_STATUS_INTERVAL_MS - (Date.now() - lastOnlineSentAtMs);
    if (remaining <= 0) sendOnlineStatus();
    statusTimer = setTimeout(() => {
      statusTimer = undefined;
      scheduleStatusHeartbeat();
    }, remaining <= 0 ? ONLINE_STATUS_INTERVAL_MS : remaining);
    statusTimer.unref();
  };

  const stop = async () => {
    clearStatusTimer();
    activeTypingChats.clear();
    reactionTracker.clear();
    log.log('Disconnecting...');
    await client.destroy();
    log.log('Disconnected');
  };

  const adaptCachedMessageAsync = async (
    message: Api.Message | Api.MessageService,
  ): Promise<TelegramMessage | null> => {
    await ensureFullRichMessage(message);
    return adaptCachedMessage(message);
  };

  const toMessages = async (messages: Api.Message[]): Promise<TelegramMessage[]> => {
    const converted = await Promise.all(messages.map(message => adaptCachedMessageAsync(message)));
    return converted.filter((msg): msg is TelegramMessage => msg !== null);
  };

  const fetchMessageRange = async (chatId: string, afterId: number, throughId: number): Promise<TelegramMessage[]> => {
    const messages = await client.getMessages(chatId, {
      limit: undefined,
      minId: afterId,
      maxId: throughId + 1,
      reverse: true,
    });
    return await toMessages([...messages]);
  };

  const fetchMessage = async (chatId: string, messageId: number): Promise<TelegramMessage | undefined> => {
    const messages = await client.getMessages(chatId, { ids: [messageId] });
    const message = messages[0];
    return message ? ((await adaptCachedMessageAsync(message)) ?? undefined) : undefined;
  };

  const fetchRichMessageContent = async (
    chatId: string,
    messageId: number,
  ): Promise<RichMessageContent | undefined> => {
    try {
      const full = await client.getRichMessage(chatId, messageId);
      if (!(full instanceof Api.Message) || !(full.richMessage instanceof Api.RichMessage) || full.richMessage.blocks.length === 0)
        return undefined;
      cacheMessageMediaHandles(full);
      const content = convertMessageContent(full);
      if (!content.richContent) return undefined;
      return {
        text: content.text,
        richContent: content.richContent,
        ...(content.attachments ? { attachments: content.attachments } : {}),
      };
    } catch (error) {
      if (
        isInaccessibleChatError(error)
        || error instanceof MessageIdInvalidError
        || error instanceof MsgIdInvalidError
      ) {
        log.withError(error).withFields({ chatId, messageId }).debug('Skipping rich message fetch for unavailable message');
        return undefined;
      }
      throw error;
    }
  };

  const fetchLatestPinnedMessage = async (chatId: string): Promise<TelegramMessage | undefined> => {
    try {
      const messages = await client.getMessages(chatId, {
        filter: new Api.InputMessagesFilterPinned(),
        limit: 1,
      });
      const message = messages[0];
      return message ? ((await adaptCachedMessageAsync(message)) ?? undefined) : undefined;
    } catch (error) {
      if (isInaccessibleChatError(error)) {
        log.withError(error).withFields({ chatId }).debug('Skipping pinned message search for inaccessible chat');
        return undefined;
      }
      throw error;
    }
  };

  const invokeFullChat = async (chatId: string): Promise<Api.messages.ChatFull | null> => {
    const inputPeer = await client.getInputEntity(chatId);
    if (inputPeer instanceof Api.InputPeerChannel)
      return await client.invoke(new Api.channels.GetFullChannel({ channel: inputPeer }));
    if (inputPeer instanceof Api.InputPeerChat)
      return await client.invoke(new Api.messages.GetFullChat({ chatId: inputPeer.chatId }));
    return null;
  };

  const fetchChatProfile = async (
    chatId: string,
    opts?: FetchChatProfileOptions,
  ): Promise<TelegramChatProfile | null> => {
    try {
      const result = await invokeFullChat(chatId);
      if (!result) return null;
      for (const user of result.users) cacheUserEntity(user);
      const fullChat = result.fullChat;
      if (
        (fullChat instanceof Api.ChannelFull || fullChat instanceof Api.ChatFull)
        && fullChat.chatPhoto instanceof Api.Photo
      ) {
        cacheChatPhoto(fullChat.chatPhoto);
      }
      const extracted = extractChatProfile(result);
      if (!extracted) return null;
      const includePinned = opts?.includePinnedMessage ?? true;
      const pinnedMessage = includePinned && extracted.pinnedMessageId != null
        ? await fetchMessage(chatId, extracted.pinnedMessageId)
        : undefined;
      return {
        ...extracted,
        ...(pinnedMessage ? { pinnedMessage } : {}),
      };
    } catch (error) {
      if (isInaccessibleChatError(error)) {
        log.withError(error).withFields({ chatId }).debug('Skipping chat profile fetch for inaccessible chat');
        return null;
      }
      throw error;
    }
  };

  const nonEmptyBuffer = (result: unknown): Buffer | undefined =>
    Buffer.isBuffer(result) && result.length > 0 ? result : undefined;

  const downloadPhotoMedia = async (photo: Api.Photo, signal?: AbortSignal): Promise<Buffer | undefined> =>
    nonEmptyBuffer(await client.downloadMedia(
      new Api.MessageMediaPhoto({ photo }),
      signal ? { signal } : {},
    ));

  const downloadEntityPhoto = async (
    entity: Api.User | Api.Channel | Api.Chat,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> =>
    nonEmptyBuffer(await client.downloadProfilePhoto(entity, {
      isBig: true,
      ...(signal ? { signal } : {}),
    }));

  const downloadMessageMedia = async (
    chatId: string,
    messageId: number,
    attachmentIndex = 0,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> => {
    signal?.throwIfAborted();
    if (attachmentIndex < 0) return undefined;

    const cacheKey = messageMediaKey(chatId, messageId);
    const cached = getLru(recentMessageMedia, cacheKey);
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        const handle = cached.handles[attachmentIndex];
        if (handle) {
          try {
            const buffer = nonEmptyBuffer(await client.downloadMedia(handle, signal ? { signal } : {}));
            if (buffer) return buffer;
          } catch (error) {
            if (!(error instanceof FileReferenceExpiredError)) throw error;
            recentMessageMedia.delete(cacheKey);
          }
        }
      } else {
        recentMessageMedia.delete(cacheKey);
      }
    }

    signal?.throwIfAborted();
    const messages = await client.getMessages(chatId, { ids: [messageId] });
    signal?.throwIfAborted();
    const message = messages[0];
    if (!(message instanceof Api.Message)) return undefined;
    await ensureFullRichMessage(message);
    signal?.throwIfAborted();
    const handles = extractMessageMediaHandles(message);
    if (handles.length > 0) cacheMessageMediaHandles(message);
    const handle = handles[attachmentIndex];
    if (!handle) return undefined;
    return nonEmptyBuffer(await client.downloadMedia(handle, signal ? { signal } : {}));
  };

  const downloadWebPagePhoto = async (
    chatId: string,
    messageId: number,
    webPageId?: string,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> => {
    signal?.throwIfAborted();
    if (webPageId) {
      const cached = getLru(webPagePhotos, webPageId);
      if (cached) {
        if (cached.expiresAt > Date.now()) {
          try {
            const buffer = await downloadPhotoMedia(cached.photo, signal);
            if (buffer) return buffer;
          } catch (error) {
            if (!(error instanceof FileReferenceExpiredError)) throw error;
            webPagePhotos.delete(webPageId);
          }
        } else {
          webPagePhotos.delete(webPageId);
        }
      }
    }
    signal?.throwIfAborted();
    const messages = await client.getMessages(chatId, { ids: [messageId] });
    signal?.throwIfAborted();
    const message = messages[0];
    if (!(message?.media instanceof Api.MessageMediaWebPage)) return undefined;
    const webpage = message.media.webpage;
    if (!(webpage instanceof Api.WebPage) || !(webpage.photo instanceof Api.Photo))
      return undefined;
    return await downloadPhotoMedia(webpage.photo, signal);
  };

  const fetchChannelAdmins = async (chatId: string): Promise<ChannelAdminEntry[] | null> => {
    try {
      const channel = await client.getInputEntity(chatId);
      if (!(channel instanceof Api.InputPeerChannel)) return null;
      const result = await client.invoke(new Api.channels.GetParticipants({
        channel,
        filter: new Api.ChannelParticipantsAdmins(),
        offset: 0,
        limit: 200,
        hash: bigInt(0),
      }));
      if (!(result instanceof Api.channels.ChannelParticipants)) return null;
      return extractChannelAdmins(result.participants);
    } catch (error) {
      if (isInaccessibleChatError(error)) {
        log.withError(error).withFields({ chatId }).debug('Skipping admin fetch for inaccessible chat');
        return null;
      }
      throw error;
    }
  };

  const downloadUserProfilePhoto = async (
    userId: string,
    opts: DownloadUserProfilePhotoOptions,
  ): Promise<Buffer | undefined> => {
    if (!/^\d+$/.test(userId))
      throw new Error(`Invalid Telegram user ID: ${userId}`);
    const { photoId: targetPhotoId, accessHash, signal } = opts;
    signal?.throwIfAborted();

    const cachedPhotoKey = userPhotoKey(userId, targetPhotoId);
    const cachedPhoto = getLru(recentUserPhotos, cachedPhotoKey);
    if (cachedPhoto) {
      if (cachedPhoto.expiresAt > Date.now()) {
        try {
          const hit = await downloadPhotoMedia(cachedPhoto.photo, signal);
          if (hit) return hit;
        } catch (error) {
          if (!(error instanceof FileReferenceExpiredError)) throw error;
          recentUserPhotos.delete(cachedPhotoKey);
        }
      } else {
        recentUserPhotos.delete(cachedPhotoKey);
      }
    }

    const downloadFromUser = async (user: Api.User): Promise<Buffer | undefined> => {
      if (user.photo instanceof Api.UserProfilePhoto && String(user.photo.photoId) === targetPhotoId)
        return await downloadEntityPhoto(user, signal);
      return undefined;
    };

    const cachedUser = getLru(recentUsers, userId);
    if (cachedUser) {
      const hit = await downloadFromUser(cachedUser);
      if (hit) return hit;
    }

    let inputUser = cachedUser ? toInputUser(cachedUser) : undefined;
    if (!inputUser) {
      const resolvedAccessHash = accessHash ?? (cachedUser?.accessHash != null ? String(cachedUser.accessHash) : undefined);
      const entityLike = resolvedAccessHash
        ? new Api.InputPeerUser({ userId: bigInt(userId), accessHash: bigInt(resolvedAccessHash) })
        : bigInt(userId);
      const entity = await client.getEntity(entityLike);
      if (!(entity instanceof Api.User)) return undefined;
      cacheUserEntity(entity);

      const current = await downloadFromUser(entity);
      if (current) return current;

      inputUser = toInputUser(entity);
    }
    if (!inputUser) return undefined;

    const history = await client.invoke(new Api.photos.GetUserPhotos({
      userId: inputUser,
      offset: 0,
      maxId: bigInt(0),
      limit: 100,
    }));
    let matched: Api.Photo | undefined;
    for (const photo of history.photos) {
      if (!(photo instanceof Api.Photo)) continue;
      cacheUserPhoto(userId, photo);
      if (String(photo.id) === targetPhotoId) matched = photo;
    }
    if (matched) return await downloadPhotoMedia(matched, signal);

    // Fallback for personal/fallback profile photos returned only by users.GetFullUser.
    const full = await client.invoke(new Api.users.GetFullUser({ id: inputUser }));
    const candidates = [full.fullUser.profilePhoto, full.fullUser.personalPhoto, full.fullUser.fallbackPhoto];
    for (const candidate of candidates) {
      if (!(candidate instanceof Api.Photo)) continue;
      cacheUserPhoto(userId, candidate);
      if (String(candidate.id) === targetPhotoId)
        return await downloadPhotoMedia(candidate, signal);
    }
    return undefined;
  };

  const downloadChatProfilePhoto = async (
    chatId: string,
    opts: DownloadChatProfilePhotoOptions,
  ): Promise<Buffer | undefined> => {
    const { photoId: targetPhotoId, signal } = opts;
    signal?.throwIfAborted();

    const cachedEntry = getLru(recentChatPhotos, targetPhotoId);
    if (cachedEntry) {
      if (cachedEntry.expiresAt > Date.now()) {
        try {
          const hit = await downloadPhotoMedia(cachedEntry.photo, signal);
          if (hit) return hit;
        } catch (error) {
          if (!(error instanceof FileReferenceExpiredError)) throw error;
          recentChatPhotos.delete(targetPhotoId);
        }
      } else {
        recentChatPhotos.delete(targetPhotoId);
      }
    }

    const entity = await client.getEntity(chatId);
    if (
      (entity instanceof Api.Channel || entity instanceof Api.Chat)
      && entity.photo instanceof Api.ChatPhoto
      && String(entity.photo.photoId) === targetPhotoId
    ) {
      return await downloadEntityPhoto(entity, signal);
    }

    return undefined;
  };

  // Telegram only delivers UpdateChatUserTyping / UpdateChannelUserTyping to a
  // userbot session while the account is marked online and the peer is primed.
  const setTypingPolling = (chatId: string, active: boolean): void => {
    if (active) {
      const wasActive = activeTypingChats.has(chatId);
      activeTypingChats.add(chatId);
      if (!wasActive) {
        void client.getInputEntity(chatId).catch(error => {
          log.withError(error).withFields({ chatId }).warn('openChat failed');
        });
      }
      scheduleStatusHeartbeat();
    } else {
      activeTypingChats.delete(chatId);
      if (activeTypingChats.size === 0) clearStatusTimer();
    }
  };

  return {
    start,
    stop,
    onMessage: messageBus.on,
    onMessageEdit: editBus.on,
    onMessageDelete: deleteBus.on,
    onTyping: typingBus.on,
    onReactionUpdate: reactionBus.on,
    onWebPageUpdate: webPageBus.on,
    onParticipantUpdate: participantBus.on,
    onPinnedUpdate: pinnedBus.on,
    onChannelUpdate: channelUpdateBus.on,
    fetchMessageRange,
    fetchMessage,
    fetchRichMessageContent,
    fetchLatestPinnedMessage,
    fetchChatProfile,
    dialogTopMessageIds: () => topMessageIds,
    fetchChannelAdmins,
    cacheUserEntity,
    getCachedUser,
    cacheUserPhoto,
    cacheChatPhoto,
    downloadMessageMedia,
    downloadWebPagePhoto,
    downloadUserProfilePhoto,
    downloadChatProfilePhoto,
    setTypingPolling,
    raw: () => client,
  };
};
