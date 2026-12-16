import {
  collectLinks,
  extractPlainText,
  hasRichOnlyNodes,
  parseHtmlTree,
} from './html-parser';
import {
  renderCaptionDegraded,
  renderPlainHtml,
  renderRichFlow,
} from './html-render';

export { splitTelegramPlainHtml, TELEGRAM_MAX_MESSAGE_LENGTH } from './html-split';

export interface PreparedTelegramHtml {
  mode: 'plain' | 'rich';
  html: string;
  plainText: string;
  mentionUserIds: string[];
  linkUrls: string[];
}

export interface PreparedTelegramCaptionHtml {
  html: string;
  mentionUserIds: string[];
}

export const prepareTelegramHtml = (input: string): PreparedTelegramHtml => {
  const tree = parseHtmlTree(input);
  const plainText = extractPlainText(tree);
  const { mentionUserIds, linkUrls } = collectLinks(tree);
  return hasRichOnlyNodes(tree)
    ? { mode: 'rich', html: renderRichFlow(tree, 'always'), plainText, mentionUserIds, linkUrls }
    : { mode: 'plain', html: renderPlainHtml(tree), plainText, mentionUserIds, linkUrls };
};

export const prepareTelegramCaptionHtml = (input: string): PreparedTelegramCaptionHtml => {
  const tree = parseHtmlTree(input);
  const { mentionUserIds } = collectLinks(tree);
  return {
    html: hasRichOnlyNodes(tree) ? renderCaptionDegraded(tree) : renderPlainHtml(tree),
    mentionUserIds,
  };
};
