export interface RuntimeConfig {
  shell: string[];
  writeFile: string[];
  readFile: string[];
  writeFileSizeLimit: number;
  readFileSizeLimit: number;
}

export interface WebSearchConfig {
  provider: 'tavily' | 'microsoft-grounding' | 'jina' | 'exa';
  apiKey: string;
}

export interface WebFetchConfig {
  provider: 'jina';
  apiKey: string;
}

export interface ChatToolsConfig {
  banSpammer: boolean;
  bash: { defaultWaitMs: number };
  webSearch?: WebSearchConfig;
  webFetch?: WebFetchConfig;
}

export type PreviewImageDownloader = (
  imageUrl: string,
  referer?: string,
  signal?: AbortSignal,
) => Promise<Buffer>;
