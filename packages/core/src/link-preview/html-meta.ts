import { Parser } from 'htmlparser2';

export interface ParsedHtmlMeta {
  title?: string;
  siteName?: string;
  description?: string;
  author?: string;
  imageUrl?: string;
  canonicalUrl?: string;
}

const BR_TAG_RE = /<[\t\n\f\r ]*br[\t\n\f\r /]*>/gi;
const WHITESPACE_RE = /[\t\f\r ]+/g;
const MULTILINE_RE = /\n{3,}/g;

export const normalizeMetaText = (raw: string): string =>
  raw
    .replace(BR_TAG_RE, '\n')
    .replace(/\r\n?/g, '\n')
    .replace(WHITESPACE_RE, ' ')
    .replace(/ *\n */g, '\n')
    .replace(MULTILINE_RE, '\n\n')
    .trim();

const extractCharsetFromContentType = (contentType: string | null): string | undefined => {
  if (!contentType) return undefined;
  const match = /charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType);
  return match?.[1]?.trim().toLowerCase();
};

const safeDecode = (buffer: Buffer, charset: string): string => {
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
};

const resolveRelativeUrl = (raw: string | undefined, baseUrl: string): string | undefined => {
  if (!raw) return undefined;
  try {
    const resolved = new URL(raw, baseUrl);
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.href : undefined;
  } catch {
    return undefined;
  }
};

interface RawExtract {
  charset?: string;
  meta: Map<string, string>;
  canonical?: string;
  titleTag: string;
  h1Tag: string;
}

const parsePass = (html: string): RawExtract => {
  const meta = new Map<string, string>();
  let charset: string | undefined;
  let canonical: string | undefined;
  let titleTag = '';
  let h1Tag = '';
  let inTitle = false;
  let inH1 = false;
  let capturedH1 = false;

  const setMeta = (key: string, value: string | undefined): void => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed || meta.has(key)) return;
    meta.set(key, trimmed);
  };

  const parser = new Parser({
    onopentag(name, attribs) {
      if (name === 'meta') {
        if (!charset && attribs.charset) charset = attribs.charset.trim().toLowerCase();
        const httpEquiv = attribs['http-equiv']?.toLowerCase();
        if (!charset && httpEquiv === 'content-type' && attribs.content)
          charset = extractCharsetFromContentType(attribs.content);

        const prop = attribs.property?.toLowerCase();
        const metaName = attribs.name?.toLowerCase();
        const content = attribs.content;
        if (prop) setMeta(`property:${prop}`, content);
        if (metaName) setMeta(`name:${metaName}`, content);
        return;
      }
      if (name === 'link') {
        const rel = attribs.rel?.toLowerCase().split(/\s+/);
        if (!canonical && rel?.includes('canonical') && attribs.href)
          canonical = attribs.href.trim();
        return;
      }
      if (name === 'title' && titleTag === '') {
        inTitle = true;
        return;
      }
      if (name === 'h1' && !capturedH1)
        inH1 = true;
    },
    ontext(text) {
      if (inTitle) titleTag += text;
      else if (inH1) h1Tag += text;
    },
    onclosetag(name) {
      if (name === 'title') inTitle = false;
      else if (name === 'h1' && inH1) {
        inH1 = false;
        capturedH1 = true;
      }
    },
  }, { decodeEntities: true });

  parser.write(html);
  parser.end();

  return { charset, meta, canonical, titleTag, h1Tag };
};

const firstNonEmpty = (...values: Array<string | undefined>): string | undefined => {
  for (const v of values) {
    if (v && v.trim() !== '') return normalizeMetaText(v);
  }
  return undefined;
};

export const parseHtmlMetadata = (
  body: Buffer,
  pageUrl: string,
  contentTypeHeader: string | null,
): ParsedHtmlMeta => {
  const headerCharset = extractCharsetFromContentType(contentTypeHeader);
  const firstCharset = headerCharset ?? 'utf-8';
  let extracted = parsePass(safeDecode(body, firstCharset));

  const detectedCharset = extracted.charset ?? headerCharset;
  if (detectedCharset && detectedCharset !== firstCharset && detectedCharset !== 'utf-8' && detectedCharset !== 'utf8')
    extracted = parsePass(safeDecode(body, detectedCharset));

  const { meta, canonical, titleTag, h1Tag } = extracted;

  const title = firstNonEmpty(
    meta.get('property:og:title'),
    meta.get('name:twitter:title'),
    meta.get('property:twitter:title'),
    titleTag,
    h1Tag,
  );
  const siteName = firstNonEmpty(meta.get('property:og:site_name'));
  const description = firstNonEmpty(
    meta.get('property:og:description'),
    meta.get('name:twitter:description'),
    meta.get('property:twitter:description'),
    meta.get('name:description'),
  );
  const rawAuthor = firstNonEmpty(
    meta.get('name:author'),
    meta.get('property:article:author'),
  );
  // Skip URLs stuffed into `article:author` (common on WordPress / Facebook profiles).
  const author = rawAuthor && !/^https?:\/\//i.test(rawAuthor) ? rawAuthor : undefined;
  const imageUrl = resolveRelativeUrl(
    meta.get('property:og:image')
    ?? meta.get('property:og:image:url')
    ?? meta.get('name:twitter:image')
    ?? meta.get('property:twitter:image')
    ?? meta.get('name:twitter:image:src'),
    pageUrl,
  );
  const canonicalUrl = resolveRelativeUrl(
    meta.get('property:og:url') ?? canonical,
    pageUrl,
  );

  return {
    ...(title ? { title } : {}),
    ...(siteName ? { siteName } : {}),
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(canonicalUrl ? { canonicalUrl } : {}),
  };
};

const BLOCK_PAGE_TITLES = [
  /^验证码_哔哩哔哩$/,
  /^视频去哪了呢/,
  /^Just a moment\.\.\.$/i,
  /^Attention Required!\s*\|\s*Cloudflare$/i,
  /^Weixin Official Accounts Platform$/i,
  /^环境异常$/,
  /^Access Denied$/i,
  /^403 Forbidden$/i,
];

export const isShellOrBlockPage = (meta: ParsedHtmlMeta, finalUrl: string): boolean => {
  const title = meta.title?.trim() ?? '';
  const desc = meta.description?.trim() ?? '';
  if (!title && !desc) return true;
  if (BLOCK_PAGE_TITLES.some(re => re.test(title))) return true;

  try {
    const host = new URL(finalUrl).hostname.toLowerCase();
    if (host === 'm.youtube.com' && title === 'YouTube') return true;
    if ((host === 'www.xiaohongshu.com' || host === 'xiaohongshu.com') && title.startsWith('小红书') && !desc)
      return true;
    if ((host === 'www.zhihu.com' || host === 'zhihu.com') && title.startsWith('知乎 - 有问题'))
      return true;
  } catch {
    return false;
  }

  return false;
};
