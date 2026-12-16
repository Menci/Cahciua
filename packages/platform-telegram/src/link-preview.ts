import { isSupergroupChatId } from './peer';

const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.org', 'telegram.dog']);

const telegramPathPrefix = (chatId: string): string =>
  isSupergroupChatId(chatId) ? `https://t.me/c/${chatId.slice(4)}/` : '';

/**
 * Enables Telegram link previews for `https://t.me/c/<id>/...` deep links into
 * the current `-100` chat and non-Telegram `http(s)` URLs with a query or at
 * least two path segments, avoiding preview clutter from homepages,
 * single-segment paths, and other Telegram links.
 */
export const qualifiesForPreview = (rawUrl: string, chatId?: string): boolean => {
  const prefix = chatId ? telegramPathPrefix(chatId) : '';
  if (prefix !== '' && rawUrl.startsWith(prefix))
    return true;
  let url: URL;
  try { url = new URL(rawUrl); } catch { return false; }
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? !TELEGRAM_HOSTS.has(url.hostname.toLowerCase()) && !url.hostname.toLowerCase().endsWith('.telegram.org')
      && (url.search.length > 1 || url.pathname.split('/').filter(Boolean).length >= 2)
    : false;
};

export const decideLinkPreviewOptions = (
  plainText: string,
  linkUrls: readonly string[],
  chatId?: string,
): { linkPreview: boolean } => {
  const prefix = chatId ? telegramPathPrefix(chatId) : '';
  const hasOwnDeepLink = prefix !== '' && plainText.includes(prefix);
  const hasQualifyingUrl = linkUrls.some(url => qualifiesForPreview(url, chatId));
  return { linkPreview: hasOwnDeepLink || hasQualifyingUrl };
};
