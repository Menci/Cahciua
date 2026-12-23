import type { ToolDefinition } from '@cahciua/agent';
import { retryTransient } from '@cahciua/contracts';
import type { WebFetchConfig, WebSearchConfig } from '@cahciua/contracts';
import * as v from 'valibot';

interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  page_age?: string;
}

const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_MAX_RESULTS = 5;
const SEARCH_MAX_SNIPPET_CHARS = 600;
const JINA_PAGE_TIMEOUT_SEC = 15;
const JINA_FETCH_TIMEOUT_MS = 30_000;

const combineTimeoutSignal = (timeoutMs: number, signal?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

const makeHttpStatusError = (status: number, message: string): Error =>
  Object.assign(new Error(message), { status });

const postSearchJson = async <T>(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> =>
  await retryTransient(async () => {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: combineTimeoutSignal(SEARCH_TIMEOUT_MS, signal),
    });
    if (!resp.ok) throw makeHttpStatusError(resp.status, `HTTP ${resp.status}: ${url}`);
    return await resp.json() as T;
  }, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 3_000, signal });

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

const truncateSnippet = (text: string, maxChars: number): string => {
  const trimmed = text.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`;
};

const toResultItem = (
  title: unknown,
  url: unknown,
  snippet: unknown,
  pageAge?: unknown,
): WebSearchResultItem[] => {
  if (typeof title !== 'string' || typeof url !== 'string') return [];
  const age = nonEmptyString(pageAge);
  return [{
    title,
    url,
    snippet: typeof snippet === 'string' ? truncateSnippet(snippet, SEARCH_MAX_SNIPPET_CHARS) : '',
    ...(age ? { page_age: age } : {}),
  }];
};

const searchWeb = async (
  config: WebSearchConfig,
  query: string,
  signal?: AbortSignal,
): Promise<WebSearchResultItem[]> => {
  switch (config.provider) {
  case 'tavily': {
    const data = await postSearchJson<{
      results?: { title?: unknown; url?: unknown; content?: unknown; published_date?: unknown }[];
    }>('https://api.tavily.com/search', {}, {
      api_key: config.apiKey,
      query,
      search_depth: 'basic',
      include_answer: false,
      max_results: SEARCH_MAX_RESULTS,
    }, signal);
    return (data.results ?? []).flatMap(r => toResultItem(r.title, r.url, r.content, r.published_date));
  }
  case 'microsoft-grounding': {
    // Passing `maxLength` activates Microsoft Web IQ's query-focused passage
    // extraction instead of returning ~2.5 KB raw page chunks per result.
    const data = await postSearchJson<{
      webResults?: { title?: unknown; url?: unknown; content?: unknown; crawledAt?: unknown; lastUpdatedAt?: unknown }[];
    }>('https://api.microsoft.ai/v3/search/web', { 'x-apikey': config.apiKey }, {
      query,
      maxResults: SEARCH_MAX_RESULTS,
      maxLength: SEARCH_MAX_SNIPPET_CHARS,
      contentFormat: 'passage',
    }, signal);
    return (data.webResults ?? []).flatMap(r =>
      toResultItem(r.title, r.url, r.content, nonEmptyString(r.lastUpdatedAt) ?? nonEmptyString(r.crawledAt)));
  }
  case 'jina': {
    const data = await postSearchJson<{
      data?: { title?: unknown; url?: unknown; content?: unknown; date?: unknown }[];
    }>('https://s.jina.ai/', {
      Accept: 'application/json',
      'X-Retain-Images': 'none',
      Authorization: `Bearer ${config.apiKey}`,
    }, { q: query, count: SEARCH_MAX_RESULTS }, signal);
    return (data.data ?? []).flatMap(r => toResultItem(r.title, r.url, r.content, r.date));
  }
  case 'exa': {
    const data = await postSearchJson<{
      results?: { title?: unknown; url?: unknown; text?: unknown; publishedDate?: unknown }[];
    }>('https://api.exa.ai/search', {
      Accept: 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
    }, {
      query,
      numResults: SEARCH_MAX_RESULTS,
      type: 'auto',
      contents: { text: { maxCharacters: SEARCH_MAX_SNIPPET_CHARS } },
    }, signal);
    return (data.results ?? []).flatMap(r => toResultItem(r.title, r.url, r.text, r.publishedDate));
  }
  }
};

interface JinaReaderResponse {
  code: number;
  name?: string;
  message?: string;
  data?: { title?: string; url?: string; content?: string } | null;
}

const fetchWebPage = async (
  config: WebFetchConfig,
  url: string,
  signal?: AbortSignal,
): Promise<{ title?: string; url: string; content: string }> => {
  const endpoint = `https://r.jina.ai/${url}`;
  return await retryTransient(async () => {
    const resp = await fetch(endpoint, {
      headers: {
        Accept: 'application/json',
        'X-Engine': 'auto',
        'X-Timeout': String(JINA_PAGE_TIMEOUT_SEC),
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      signal: combineTimeoutSignal(JINA_FETCH_TIMEOUT_MS, signal),
    });

    const rawText = await resp.text();
    let body: JinaReaderResponse | null = null;
    try {
      body = JSON.parse(rawText) as JinaReaderResponse;
    } catch {
      body = null;
    }

    if (!resp.ok || body?.code !== 200 || !body.data) {
      const status = !resp.ok
        ? resp.status
        : (typeof body?.code === 'number' ? body.code : resp.status);
      const detail = body?.message ?? body?.name ?? rawText.trim();
      const message = !resp.ok && !detail
        ? `HTTP ${status}: ${endpoint}`
        : `Jina Reader failed (${status})${detail ? `: ${detail}` : ''}`;
      throw makeHttpStatusError(status, message);
    }

    return {
      url: body.data.url ?? url,
      content: body.data.content ?? '',
      ...(body.data.title ? { title: body.data.title } : {}),
    };
  }, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 3_000, signal });
};

const WebSearchSchema = v.object({
  query: v.pipe(v.string(), v.minLength(1), v.description('The search query.')),
});

export const createWebSearchTool = (config: WebSearchConfig): ToolDefinition => ({
  name: 'web_search',
  description: 'Search the web. Returns up to 5 results with title, URL, and a concise query-focused excerpt (up to ~600 chars each). Use web_fetch when you need full page details.',
  schema: WebSearchSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: async (input, ctx) => {
    const { query } = input as v.InferOutput<typeof WebSearchSchema>;
    const results = await searchWeb(config, query, ctx.signal);
    return { content: JSON.stringify({ results }) };
  },
});

const WebFetchSchema = v.object({
  url: v.pipe(v.string(), v.minLength(1), v.description('The full URL of the page to fetch (including https://).')),
});

export const createWebFetchTool = (config: WebFetchConfig): ToolDefinition => ({
  name: 'web_fetch',
  description: 'Fetch a web page by URL and return its content as clean, readable Markdown. Inside exec, extract or slice the relevant section when a page is long rather than printing the whole document.',
  schema: WebFetchSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: async (input, ctx) => {
    const { url } = input as v.InferOutput<typeof WebFetchSchema>;
    const result = await fetchWebPage(config, url, ctx.signal);
    const header = [
      result.title ? `Title: ${result.title}` : undefined,
      `URL: ${result.url}`,
    ].filter(Boolean).join('\n');
    return { content: `${header}\n\n${result.content}` };
  },
});
