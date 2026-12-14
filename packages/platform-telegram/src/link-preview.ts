import { Api } from 'teleproto';

const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.org', 'telegram.dog']);

const telegramPathPrefix = (chatId: string): string =>
  chatId.startsWith('-100') ? `https://t.me/c/${chatId.slice(4)}/` : '';

/**
 * Enables Telegram link previews for `https://t.me/c/<id>/...` deep links into
 * the current `-100` chat and non-Telegram `http(s)` URLs with a query or at
 * least two path segments, avoiding preview clutter from homepages,
 * single-segment paths, and other Telegram links.
 */
export const qualifiesForPreview = (rawUrl: string, chatId?: string): boolean => {
  if (chatId && telegramPathPrefix(chatId) !== '' && rawUrl.startsWith(telegramPathPrefix(chatId)))
    return true;
  let url: URL;
  try { url = new URL(rawUrl); } catch { return false; }
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? !TELEGRAM_HOSTS.has(url.hostname.toLowerCase()) && !url.hostname.toLowerCase().endsWith('.telegram.org')
      && (url.search.length > 1 || url.pathname.split('/').filter(Boolean).length >= 2)
    : false;
};

export const decideLinkPreviewOptions = (
  text: string,
  entities: ReadonlyArray<Api.TypeMessageEntity>,
  chatId?: string,
): { linkPreview: boolean } => {
  const hasOwnDeepLink = chatId != null
    && text.includes(telegramPathPrefix(chatId));
  const hasQualifyingUrl = entities.some(entity =>
    entity instanceof Api.MessageEntityTextUrl
      ? qualifiesForPreview(entity.url, chatId)
      : entity instanceof Api.MessageEntityUrl
        ? qualifiesForPreview(text.slice(entity.offset, entity.offset + entity.length), chatId)
        : false);
  return { linkPreview: hasOwnDeepLink || hasQualifyingUrl };
};
