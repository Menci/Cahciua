import type { Logger } from '@guiiai/logg';
import { Api, TelegramClient } from 'teleproto';
import { DeletedMessage, EditedMessage, NewMessage, Raw } from 'teleproto/events';
import type { DeletedMessageEvent } from 'teleproto/events';
import type { StringSession } from 'teleproto/sessions';

import type { TelegramMessage, TelegramMessageDelete, TelegramMessageEdit, TelegramWebPage } from './message';
import { convertWebPage, fromTeleprotoDelete, fromTeleprotoEdit, fromTeleprotoMessage } from './message/teleproto';
import { createTeleprotoLogger } from './teleproto-logger';
import { isTypingLikeAction } from './typing-action';

export interface UserbotOptions {
  apiId: number;
  apiHash: string;
  session: StringSession;
}

export interface TypingEvent {
  chatId: string;
  userId: string;
}

export interface WebPageUpdateEvent {
  chatId?: string;
  webPage: TelegramWebPage;
}

export interface UserbotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onMessage: (handler: (msg: TelegramMessage) => void) => void;
  onMessageEdit: (handler: (edit: TelegramMessageEdit) => void) => void;
  onMessageDelete: (handler: (del: TelegramMessageDelete) => void) => void;
  onTyping: (handler: (event: TypingEvent) => void) => void;
  onWebPageUpdate?: (handler: (event: WebPageUpdateEvent) => void) => void;
  /** Messages with `afterId < id <= throughId`, oldest first, without metadata resolution. */
  fetchMessageRange(chatId: string, afterId: number, throughId: number): Promise<TelegramMessage[]>;
  /** Latest message id per dialog, as listed when the client started. */
  dialogTopMessageIds(): ReadonlyMap<string, number>;
  downloadMessageMedia(chatId: string, messageId: number): Promise<Buffer | undefined>;
  downloadWebPagePhotoById?: (webPageId: string) => Promise<Buffer | undefined>;
  downloadWebPagePhoto?: (chatId: string, messageId: number) => Promise<Buffer | undefined>;
  openChat(chatId: string): Promise<void>;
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
  const webPageBus = createChannel<WebPageUpdateEvent>('userbot:webpage');

  const WEB_PAGE_PHOTO_TTL_MS = 120_000;
  const webPagePhotos = new Map<string, { photo: Api.Photo; expiresAt: number }>();

  const cacheWebPagePhoto = (webpage: Api.TypeWebPage | undefined): void => {
    if (!(webpage instanceof Api.WebPage) || !(webpage.photo instanceof Api.Photo))
      return;
    const now = Date.now();
    for (const [id, entry] of webPagePhotos) {
      if (entry.expiresAt <= now) webPagePhotos.delete(id);
    }
    webPagePhotos.set(String(webpage.id), { photo: webpage.photo, expiresAt: now + WEB_PAGE_PHOTO_TTL_MS });
  };

  const cacheMessageWebPagePhoto = (message: Api.Message | Api.MessageService): void => {
    if (message instanceof Api.Message && message.media instanceof Api.MessageMediaWebPage)
      cacheWebPagePhoto(message.media.webpage);
  };

  const registerHandlers = () => {
    client.addEventHandler(event => {
      if (!event.message) return;
      cacheMessageWebPagePhoto(event.message);
      const message = fromTeleprotoMessage(event.message, 'userbot', event._entities);
      if (message) messageBus.emit(message);
    }, new NewMessage({}));

    client.addEventHandler(event => {
      if (!event.message) return;
      cacheMessageWebPagePhoto(event.message);
      const edit = fromTeleprotoEdit(event.message, event._entities);
      if (edit) editBus.emit(edit);
    }, new EditedMessage({}));

    client.addEventHandler((event: DeletedMessageEvent) => {
      const update = event.originalUpdate;
      if (!(update instanceof Api.UpdateDeleteChannelMessages)) return;
      deleteBus.emit(fromTeleprotoDelete(`-100${update.channelId}`, event.deletedIds));
    }, new DeletedMessage({}));

    client.addEventHandler((update: Api.TypeUpdate) => {
      if (update instanceof Api.UpdateChannelUserTyping) {
        const chatId = `-100${update.channelId}`;
        if (update.fromId instanceof Api.PeerUser && isTypingLikeAction(update.action))
          typingBus.emit({ chatId, userId: String(update.fromId.userId) });
      } else if (update instanceof Api.UpdateChatUserTyping) {
        const chatId = `-${update.chatId}`;
        if (update.fromId instanceof Api.PeerUser && isTypingLikeAction(update.action))
          typingBus.emit({ chatId, userId: String(update.fromId.userId) });
      }
    }, new Raw({ types: [Api.UpdateChannelUserTyping, Api.UpdateChatUserTyping] }));

    client.addEventHandler((update: Api.TypeUpdate) => {
      if (update instanceof Api.UpdateChannelWebPage) {
        cacheWebPagePhoto(update.webpage);
        const webPage = convertWebPage(update.webpage);
        if (webPage) webPageBus.emit({ chatId: `-100${update.channelId}`, webPage });
      } else if (update instanceof Api.UpdateWebPage) {
        cacheWebPagePhoto(update.webpage);
        const webPage = convertWebPage(update.webpage);
        if (webPage) webPageBus.emit({ webPage });
      }
    }, new Raw({ types: [Api.UpdateChannelWebPage, Api.UpdateWebPage] }));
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
      if (dialog.id != null && dialog.message) topMessageIds.set(dialog.id.toString(), dialog.message.id);
    }
  };

  const stop = async () => {
    log.log('Disconnecting...');
    await client.destroy();
    log.log('Disconnected');
  };

  const toMessages = (messages: Api.Message[]): TelegramMessage[] =>
    messages.flatMap(message => {
      cacheMessageWebPagePhoto(message);
      const converted = fromTeleprotoMessage(message, 'userbot');
      return converted ? [converted] : [];
    });

  const fetchMessageRange = async (chatId: string, afterId: number, throughId: number): Promise<TelegramMessage[]> => {
    const messages = await client.getMessages(chatId, {
      limit: undefined,
      minId: afterId,
      maxId: throughId + 1,
      reverse: true,
    });
    return toMessages([...messages]);
  };

  const downloadMessageMedia = async (chatId: string, messageId: number): Promise<Buffer | undefined> => {
    const messages = await client.getMessages(chatId, { ids: [messageId] });
    const message = messages[0];
    if (!message?.media) return undefined;
    const result = await client.downloadMedia(message, {});
    return Buffer.isBuffer(result) ? result : undefined;
  };

  const downloadWebPagePhotoById = async (webPageId: string): Promise<Buffer | undefined> => {
    const cached = webPagePhotos.get(webPageId);
    if (!cached || cached.expiresAt <= Date.now()) return undefined;
    const result = await client.downloadMedia(new Api.MessageMediaPhoto({ photo: cached.photo }), {});
    return Buffer.isBuffer(result) ? result : undefined;
  };

  const downloadWebPagePhoto = async (chatId: string, messageId: number): Promise<Buffer | undefined> => {
    const messages = await client.getMessages(chatId, { ids: [messageId] });
    const message = messages[0];
    if (!(message?.media instanceof Api.MessageMediaWebPage)) return undefined;
    const webpage = message.media.webpage;
    if (!(webpage instanceof Api.WebPage) || !(webpage.photo instanceof Api.Photo))
      return undefined;
    const result = await client.downloadMedia(new Api.MessageMediaPhoto({ photo: webpage.photo }), {});
    return Buffer.isBuffer(result) ? result : undefined;
  };

  const openChat = async (chatId: string) => {
    await client.getInputEntity(chatId);
  };

  return {
    start,
    stop,
    onMessage: messageBus.on,
    onMessageEdit: editBus.on,
    onMessageDelete: deleteBus.on,
    onTyping: typingBus.on,
    onWebPageUpdate: webPageBus.on,
    fetchMessageRange,
    dialogTopMessageIds: () => topMessageIds,
    downloadMessageMedia,
    downloadWebPagePhotoById,
    downloadWebPagePhoto,
    openChat,
    raw: () => client,
  };
};
