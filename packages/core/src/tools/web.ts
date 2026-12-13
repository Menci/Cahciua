import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

export interface WebSearchConfig {
  provider: 'tavily' | 'microsoft-grounding' | 'jina' | 'exa';
  apiKey: string;
}

export interface WebFetchConfig {
  provider: 'jina';
  jina: { apiKey: string };
}

interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  /** ISO8601 last-updated/crawled/published date, when the backend exposes one. */
  page_age?: string;
}

interface WebFetchResult {
  title?: string;
  url: string;
  content: string;
}

const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_MAX_RESULTS = 5;
const JINA_PAGE_TIMEOUT_SEC = 15;
const JINA_FETCH_TIMEOUT_MS = 30_000;

const postSearchJson = async <T>(url: string, headers: Record<string, string>, body: Record<string, unknown>): Promise<T> => {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${url}`);
  return await resp.json() as T;
};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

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
    snippet: typeof snippet === 'string' ? snippet : '',
    ...(age ? { page_age: age } : {}),
  }];
};

const searchWeb = async (config: WebSearchConfig, query: string): Promise<WebSearchResultItem[]> => {
  switch (config.provider) {
  case 'tavily': {
    // Discard Tavily's synthesized `answer` so cross-provider shape stays uniform.
    const data = await postSearchJson<{
      results?: { title?: unknown; url?: unknown; content?: unknown; published_date?: unknown }[];
    }>('https://api.tavily.com/search', {}, {
      api_key: config.apiKey,
      query,
      search_depth: 'basic',
      include_answer: false,
      max_results: SEARCH_MAX_RESULTS,
    });
    return (data.results ?? []).flatMap(r => toResultItem(r.title, r.url, r.content, r.published_date));
  }

  case 'microsoft-grounding': {
    // Docs: https://dashboard.microsoft.ai/documentation/api-reference/web/
    // `contentFormat: 'passage'` extracts query-relevant paragraphs into `content`.
    const data = await postSearchJson<{
      webResults?: { title?: unknown; url?: unknown; content?: unknown; crawledAt?: unknown; lastUpdatedAt?: unknown }[];
    }>('https://api.microsoft.ai/v3/search/web', { 'x-apikey': config.apiKey }, {
      query,
      maxResults: SEARCH_MAX_RESULTS,
      contentFormat: 'passage',
    });
    return (data.webResults ?? []).flatMap(r =>
      toResultItem(r.title, r.url, r.content, nonEmptyString(r.lastUpdatedAt) ?? nonEmptyString(r.crawledAt)));
  }

  case 'jina': {
    // `X-Retain-Images: none` keeps snippets compact without image link bloat.
    const data = await postSearchJson<{
      data?: { title?: unknown; url?: unknown; content?: unknown; date?: unknown }[];
    }>('https://s.jina.ai/', {
      Accept: 'application/json',
      'X-Retain-Images': 'none',
      Authorization: `Bearer ${config.apiKey}`,
    }, { q: query, count: SEARCH_MAX_RESULTS });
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
      contents: { text: true },
    });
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

const fetchWebPage = async (config: WebFetchConfig, url: string): Promise<WebFetchResult> => {
  switch (config.provider) {
  case 'jina': {
    const apiKey = config.jina.apiKey;
    // `X-Engine: auto` lets Jina fall back to a headless browser for JS pages;
    // default caching and link/image retention stay enabled.
    const endpoint = `https://r.jina.ai/${url}`;
    const resp = await fetch(endpoint, {
      headers: {
        Accept: 'application/json',
        'X-Engine': 'auto',
        'X-Timeout': String(JINA_PAGE_TIMEOUT_SEC),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(JINA_FETCH_TIMEOUT_MS),
    });

    const rawText = await resp.text();
    let body: JinaReaderResponse | null = null;
    try {
      body = JSON.parse(rawText) as JinaReaderResponse;
    } catch {
      body = null;
    }

    if (!resp.ok || body?.code !== 200 || !body.data) {
      const detail = body?.message ?? body?.name ?? rawText.trim();
      if (!resp.ok && !detail) throw new Error(`HTTP ${resp.status}: ${endpoint}`);
      throw new Error(`Jina Reader failed (${resp.status})${detail ? `: ${detail}` : ''}`);
    }

    return {
      url: body.data.url ?? url,
      content: body.data.content ?? '',
      ...(body.data.title ? { title: body.data.title } : {}),
    };
  }
  }
};

export const createWebSearchTool = (config: WebSearchConfig): CahciuaTool => createTool({
  name: 'web_search',
  description: 'Search the web. Returns up to 5 results with title, URL, and a relevant snippet/passage.',
  schema: v.object({
    query: v.pipe(v.string(), v.minLength(1), v.description('The search query.')),
  }),
  execute: async ({ query }) => ({
    content: JSON.stringify({ results: await searchWeb(config, query) }),
    requiresFollowUp: true,
  }),
});

export const createWebFetchTool = (config: WebFetchConfig): CahciuaTool => createTool({
  name: 'web_fetch',
  description: 'Fetch a web page by URL and return its content as clean, readable Markdown. Use this to read articles, docs, or any page the conversation references.',
  schema: v.object({
    url: v.pipe(v.string(), v.minLength(1), v.description('The full URL of the page to fetch (including https://).')),
  }),
  execute: async ({ url }) => {
    const result = await fetchWebPage(config, url);
    const header = [
      result.title ? `Title: ${result.title}` : undefined,
      `URL: ${result.url}`,
    ].filter(Boolean).join('\n');
    return { content: `${header}\n\n${result.content}`, requiresFollowUp: true };
  },
});
