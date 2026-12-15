const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

export const sliceUtf8Prefix = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (bytes + segBytes > maxBytes) break;
    bytes += segBytes;
    end += segment.length;
  }
  return text.slice(0, end);
};

export const sliceUtf8Suffix = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const segments = [...graphemeSegmenter.segment(text)];
  let bytes = 0;
  let start = text.length;
  for (let i = segments.length - 1; i >= 0; i--) {
    const { segment, index } = segments[i]!;
    const segBytes = Buffer.byteLength(segment, 'utf8');
    if (bytes + segBytes > maxBytes) break;
    bytes += segBytes;
    start = index;
  }
  return text.slice(start);
};

export const truncateUtf8HeadTail = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;

  const markerTemplate = (omitted: number) =>
    `\n... [truncated ${omitted} bytes to fit prompt budget] ...\n`;
  const maxMarkerBytes = Buffer.byteLength(markerTemplate(totalBytes), 'utf8');
  if (maxBytes < maxMarkerBytes)
    return sliceUtf8Prefix(text, maxBytes);

  const available = maxBytes - maxMarkerBytes;
  const headBudget = Math.floor(available * 0.6);
  const tailBudget = available - headBudget;

  const head = sliceUtf8Prefix(text, headBudget);
  const tail = sliceUtf8Suffix(text, tailBudget);
  const omitted = Math.max(1, totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  return `${head}${markerTemplate(omitted)}${tail}`;
};

export const previewForLog = (value: string, maxChars = 160): string => {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}… (${normalized.length} chars)`;
};
