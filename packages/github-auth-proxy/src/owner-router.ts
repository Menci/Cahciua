export const INTERCEPTED_GITHUB_HOSTS = [
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'uploads.github.com',
] as const;

export type GithubHost = (typeof INTERCEPTED_GITHUB_HOSTS)[number];

const INTERCEPTED_HOST_SET: ReadonlySet<string> = new Set(INTERCEPTED_GITHUB_HOSTS);

export const asGithubHost = (host: string): GithubHost | null => {
  const normalized = host.toLowerCase();
  return INTERCEPTED_HOST_SET.has(normalized) ? (normalized as GithubHost) : null;
};

export type GitHttpOperation =
  | { readonly kind: 'upload_pack_refs'; readonly repoKey: string }
  | { readonly kind: 'upload_pack'; readonly repoKey: string }
  | { readonly kind: 'receive_pack'; readonly repoKey: string }
  | { readonly kind: 'other' };

export interface TokenRoutingConfig {
  readonly orgs: ReadonlyMap<string, string>;
  readonly fallback?: string;
}

export type ResolvedToken =
  | { readonly kind: 'org'; readonly owner: string; readonly token: string }
  | { readonly kind: 'fallback'; readonly owner?: string; readonly token: string }
  | { readonly kind: 'none'; readonly owner?: string };

const OWNER_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

const RESERVED_GITHUB_TOP_PATHS = new Set([
  'about',
  'account',
  'apps',
  'codespaces',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'organizations',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'security',
  'session',
  'sessions',
  'settings',
  'signup',
  'sponsors',
  'stars',
  'team',
  'topics',
  'trending',
  'users',
]);

const isValidOwner = (value: string): boolean => OWNER_SEGMENT_RE.test(value);

const parseUrlSafe = (rawUrl: string, host: string): URL | null => {
  try {
    return new URL(rawUrl, `https://${host}`);
  } catch {
    return null;
  }
};

const stripGitSuffix = (repo: string): string =>
  repo.endsWith('.git') ? repo.slice(0, -4) : repo;

const extractSearchQueryOwners = (query: string): string[] => {
  const owners: string[] = [];
  const qualifierRe = /(?:^|[\s(])(?:repo:([A-Za-z0-9-]+)\/[^\s)]+|(?:org|user):([A-Za-z0-9-]+)(?=$|[\s)]))/gi;
  for (const match of query.matchAll(qualifierRe)) {
    const candidate = match[1] ?? match[2];
    if (candidate && isValidOwner(candidate))
      owners.push(candidate.toLowerCase());
  }
  return owners;
};

const extractOwnersFromGraphQlBody = (bodyText: string): string[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return [];

  const payload = parsed as { query?: unknown; variables?: unknown };
  const queryText = typeof payload.query === 'string' ? payload.query : '';
  const owners: string[] = [];
  const pushOwner = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (isValidOwner(trimmed)) owners.push(trimmed.toLowerCase());
  };

  if (typeof payload.variables === 'object' && payload.variables !== null && !Array.isArray(payload.variables)) {
    const vars = payload.variables as Record<string, unknown>;
    for (const key of ['owner', 'org', 'organization', 'orgName', 'repoOwner'])
      pushOwner(vars[key]);

    for (const key of ['nameWithOwner', 'repoWithOwner']) {
      const value = vars[key];
      if (typeof value === 'string' && value.includes('/'))
        pushOwner(value.split('/')[0]);
    }

    // `login` / `user` only identify the target owner when the query scopes an org or repo owner.
    if (/\b(?:organization|repositoryOwner|user)\s*\(\s*login\s*:/.test(queryText)) {
      pushOwner(vars.login);
      pushOwner(vars.user);
    }

    for (const key of ['query', 'searchQuery']) {
      const value = vars[key];
      if (typeof value === 'string')
        owners.push(...extractSearchQueryOwners(value));
    }
  }

  if (queryText.length > 0) {
    const inlinePatterns = [
      /\brepository\s*\([^)]*\bowner\s*:\s*"([^"]+)"/g,
      /\b(?:organization|repositoryOwner)\s*\([^)]*\blogin\s*:\s*"([^"]+)"/g,
    ];
    for (const pattern of inlinePatterns) {
      for (const match of queryText.matchAll(pattern))
        pushOwner(match[1]);
    }
    const inlineSearchRe = /\bsearch\s*\([^)]*\bquery\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    for (const match of queryText.matchAll(inlineSearchRe)) {
      if (match[1]) owners.push(...extractSearchQueryOwners(match[1].replace(/\\"/g, '"')));
    }
  }

  return owners;
};

const extractRestPathOwners = (parsedUrl: URL): string[] => {
  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  const first = segments[0]?.toLowerCase();
  const second = segments[1];
  if ((first === 'repos' || first === 'orgs' || first === 'users') && second && isValidOwner(second))
    return [second.toLowerCase()];
  if (first === 'search') {
    const q = parsedUrl.searchParams.get('q');
    if (q) return extractSearchQueryOwners(q);
  }
  return [];
};

const extractGithubWebPathOwners = (parsedUrl: URL): string[] => {
  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  const first = segments[0];
  if (!first) return [];
  const lower = first.toLowerCase();
  if ((lower === 'orgs' || lower === 'users') && segments[1] && isValidOwner(segments[1]))
    return [segments[1].toLowerCase()];
  if (RESERVED_GITHUB_TOP_PATHS.has(lower)) return [];
  return isValidOwner(first) ? [lower] : [];
};

/** Classifies Git Smart HTTP requests on `github.com` for anonymous-first public repo handling. */
export const classifyGitHttpOperation = (
  method: string,
  rawUrl: string,
): GitHttpOperation => {
  const parsedUrl = parseUrlSafe(rawUrl, 'github.com');
  if (!parsedUrl) return { kind: 'other' };
  const segments = parsedUrl.pathname.split('/').filter(Boolean);
  if (segments.length < 3) return { kind: 'other' };
  const owner = segments[0]!;
  const repo = stripGitSuffix(segments[1]!);
  if (!isValidOwner(owner) || repo.length === 0 || RESERVED_GITHUB_TOP_PATHS.has(owner.toLowerCase()))
    return { kind: 'other' };

  const repoKey = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const tail = segments.slice(2).join('/');
  const upperMethod = method.toUpperCase();

  if (tail === 'info/refs' && (upperMethod === 'GET' || upperMethod === 'HEAD')) {
    const service = parsedUrl.searchParams.get('service');
    if (service === 'git-upload-pack') return { kind: 'upload_pack_refs', repoKey };
    if (service === 'git-receive-pack') return { kind: 'receive_pack', repoKey };
  }
  if (tail === 'git-upload-pack' && upperMethod === 'POST')
    return { kind: 'upload_pack', repoKey };
  if (tail === 'git-receive-pack' && upperMethod === 'POST')
    return { kind: 'receive_pack', repoKey };
  return { kind: 'other' };
};

export interface ExtractOwnerInput {
  readonly host: GithubHost;
  readonly method: string;
  readonly url: string;
  readonly bodyText?: string;
}

/**
 * Extracts all candidate GitHub owners referenced by a request, then picks the
 * matching org token (or falls back cleanly when no unique configured org matches).
 */
export const resolveTokenForRequest = (
  input: ExtractOwnerInput,
  routing: TokenRoutingConfig,
): ResolvedToken => {
  const parsedUrl = parseUrlSafe(input.url, input.host);
  if (!parsedUrl) {
    return routing.fallback !== undefined
      ? { kind: 'fallback', token: routing.fallback }
      : { kind: 'none' };
  }

  let candidates: string[] = [];
  switch (input.host) {
  case 'github.com':
    candidates = extractGithubWebPathOwners(parsedUrl);
    break;
  case 'raw.githubusercontent.com': {
    const first = parsedUrl.pathname.split('/').filter(Boolean)[0];
    if (first && isValidOwner(first)) candidates = [first.toLowerCase()];
    break;
  }
  case 'uploads.github.com':
    candidates = extractRestPathOwners(parsedUrl);
    break;
  case 'api.github.com':
    if (parsedUrl.pathname === '/graphql' && input.method.toUpperCase() === 'POST' && input.bodyText)
      candidates = extractOwnersFromGraphQlBody(input.bodyText);
    else
      candidates = extractRestPathOwners(parsedUrl);
    break;
  }

  const uniqueCandidates = [...new Set(candidates)];
  const matchedConfigured = uniqueCandidates.filter(owner => routing.orgs.has(owner));

  if (matchedConfigured.length === 1) {
    const owner = matchedConfigured[0]!;
    return { kind: 'org', owner, token: routing.orgs.get(owner)! };
  }

  const soleCandidate = uniqueCandidates.length === 1 ? uniqueCandidates[0] : undefined;
  if (routing.fallback !== undefined) {
    return {
      kind: 'fallback',
      ...(soleCandidate !== undefined ? { owner: soleCandidate } : {}),
      token: routing.fallback,
    };
  }
  return {
    kind: 'none',
    ...(soleCandidate !== undefined ? { owner: soleCandidate } : {}),
  };
};
