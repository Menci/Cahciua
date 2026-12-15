import { lstat, mkdir, readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import type { ToolSchema } from '@cahciua/contracts';

import type { AcpAgentCapabilities, AcpSessionPermissionPolicy } from './client';
import type { AcpEndpoint } from './index';

// AGY silently tail-truncates single session/prompt text payloads at >= 191,579 UTF-8 bytes.
export const AGY_MAX_PROMPT_BYTES = 176_000;
export const CAHCIUA_MCP_SERVER_NAME = 'cahciua';

const AGY_DATA_ROOT_DIR = '.agy-data';
const AGY_APP_DATA_SUBDIR = 'state';
const AGY_AUTH_FILES = [
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
] as const;

const SAFE_SUBPROCESS_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

const SAFE_SUBPROCESS_ENV_PREFIXES = ['LC_', 'XDG_', 'NODE_', 'NVM_'] as const;
const SECRET_ENV_KEY_PATTERN = /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL)/i;

// Managed CLI settings written inside Cahciua's isolated `.agy-data/state/settings.json`.
// Forces AGY out of `auto` mode so native file/command/URL tools always escalate to
// `session/request_permission` (where Cahciua denies them) while auto-allowing our MCP server.
const AGY_ISOLATED_SETTINGS_JSON = `${JSON.stringify({
  agentMode: '',
  toolPermission: 'request-review',
  permissions: {
    allow: [`mcp(${CAHCIUA_MCP_SERVER_NAME}/*)`],
    ask: [
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
    ],
  },
}, null, 2)}\n`;

export interface AcpSpawnSpec {
  readonly command: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface AcpProviderAdapter {
  readonly kind: 'agy';
  readonly maxPromptBytes: number;
  prepareWorkspace: (endpoint: AcpEndpoint) => Promise<string>;
  buildSpawnSpec: (endpoint: AcpEndpoint, cwd: string) => AcpSpawnSpec;
  buildMcpServerMeta: () => Record<string, unknown>;
  buildSessionMeta: (
    systemPrompt: string,
    tools: readonly ToolSchema[],
    mcpServerName: string,
    capabilities: AcpAgentCapabilities,
  ) => Record<string, unknown> | undefined;
  buildMcpInstructions: (tools: readonly ToolSchema[], mcpServerName: string) => string;
  buildConfigOptions: (endpoint: AcpEndpoint) => Array<{ configId: string; value: string }>;
}

/**
 * Filters `sourceEnv` through an explicit OS/runtime allowlist so host secrets
 * never leak into ACP child processes.
 */
export const buildAcpSubprocessEnv = (
  sourceEnv: NodeJS.ProcessEnv,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv => {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const isAllowed = SAFE_SUBPROCESS_ENV_KEYS.has(key)
      || (SAFE_SUBPROCESS_ENV_PREFIXES.some(prefix => key.startsWith(prefix)) && !SECRET_ENV_KEY_PATTERN.test(key));
    if (isAllowed) filtered[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides))
      filtered[key] = value;
  }
  return filtered;
};

const hasExplicitDataDirFlag = (args: readonly string[]): boolean =>
  args.some(arg =>
    arg === '--gemini-dir'
    || arg === '--gemini_dir'
    || arg === '--app-data-dir'
    || arg === '--app_data_dir'
    || arg.startsWith('--gemini-dir=')
    || arg.startsWith('--gemini_dir=')
    || arg.startsWith('--app-data-dir=')
    || arg.startsWith('--app_data_dir='));

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';

// Isolate ACP conversations/brain/DB away from the user's personal `~/.gemini/antigravity-cli`
// while symlinking existing OAuth token files so the isolated data dir reuses host login state.
const linkUserAuthFiles = async (appDataDir: string, sourceAppDataDir: string): Promise<void> => {
  for (const filename of AGY_AUTH_FILES) {
    const src = resolve(sourceAppDataDir, filename);
    try {
      await stat(src);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }

    const dst = resolve(appDataDir, filename);
    let replaceBrokenLink = false;
    try {
      const info = await lstat(dst);
      if (!info.isSymbolicLink()) continue;
      try {
        await stat(dst);
        continue;
      } catch (statError) {
        if (!isEnoent(statError)) throw statError;
        replaceBrokenLink = true;
      }
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    if (replaceBrokenLink) await unlink(dst);
    await symlink(src, dst);
  }
};

const ensureIsolatedSettings = async (appDataDir: string): Promise<void> => {
  const settingsFile = resolve(appDataDir, 'settings.json');
  let existing: string | undefined;
  try {
    existing = await readFile(settingsFile, 'utf8');
  } catch (error) {
    if (!isEnoent(error)) throw error;
    existing = undefined;
  }
  if (existing !== AGY_ISOLATED_SETTINGS_JSON)
    await writeFile(settingsFile, AGY_ISOLATED_SETTINGS_JSON, 'utf8');
};

const buildToolPolicyGuide = (tools: readonly ToolSchema[], mcpServerName: string): string => {
  if (tools.length === 0) {
    return [
      '## Tool Policy',
      '',
      'Do NOT call any tools (including Antigravity built-in tools). Respond directly in plain text.',
    ].join('\n');
  }

  const exposedNames = tools.map(t => `\`mcp_${mcpServerName}_${t.name}\``).join(', ');
  return [
    '## Tool Policy (Cahciua MCP Tools Only)',
    '',
    `All active tools for this session are exposed directly from the \`${mcpServerName}\` MCP server: ${exposedNames}.`,
    `Invoke them directly by their \`mcp_${mcpServerName}_<tool>\` names.`,
    'Do NOT call any Antigravity built-in host tools (such as `read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, `manage_task`, `send_message`, `define_subagent`, `invoke_subagent`, `manage_subagents`, `schedule`, `ask_question`, `list_resources`, or `read_resource`). Built-in host tools operate outside the Cahciua runtime and are rejected by permission review.',
    `For shell commands, background task management, web search/fetch, file downloads, or chat actions, always use the corresponding \`mcp_${mcpServerName}_*\` tool.`,
  ].join('\n');
};

export interface PermissionDecision {
  readonly allow: boolean;
  readonly toolName: string;
  readonly isOwnMcpTool: boolean;
  readonly refusedByPolicy: boolean;
}

const stripDefaultApiPrefix = (name: string): string =>
  name.startsWith('default_api:') ? name.slice('default_api:'.length) : name;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Classifies an ACP `session/request_permission` tool call strictly against the
 * session's registered MCP server and tool allowlist. Handles both eager tools
 * (`mcp_cahciua_<tool>`, including AGY's multi-session `-<hash8>` disambiguator)
 * and lazy `call_mcp_tool` invocations. Every AGY built-in or foreign tool is denied.
 */
export const evaluateAcpPermission = (
  rawToolCall: unknown,
  policy: AcpSessionPermissionPolicy | undefined,
): PermissionDecision => {
  const tc = isRecord(rawToolCall) ? rawToolCall : {};
  const rawName = typeof tc.name === 'string'
    ? tc.name
    : (typeof tc.title === 'string' ? tc.title : '');
  const normalizedName = stripDefaultApiPrefix(rawName.trim());

  if (!policy) {
    return {
      allow: false,
      toolName: normalizedName || 'unknown',
      isOwnMcpTool: false,
      refusedByPolicy: false,
    };
  }

  const serverPattern = new RegExp(`^mcp_${escapeRegExp(policy.serverName)}(?:-[a-f0-9]+)?_(.+)$`);
  const eagerMatch = serverPattern.exec(normalizedName);
  if (eagerMatch) {
    const toolName = eagerMatch[1]!;
    if (policy.allowedTools.has(toolName)) {
      if (policy.refuseAll()) {
        return { allow: false, toolName, isOwnMcpTool: true, refusedByPolicy: true };
      }
      return { allow: true, toolName, isOwnMcpTool: true, refusedByPolicy: false };
    }
  }

  if (normalizedName === 'call_mcp_tool') {
    const input = isRecord(tc.rawInput) ? tc.rawInput : (isRecord(tc.args) ? tc.args : {});
    const serverName = typeof input.ServerName === 'string' ? input.ServerName : '';
    const toolName = typeof input.ToolName === 'string' ? input.ToolName : '';
    const matchesServer = serverName === policy.serverName
      || serverName.startsWith(`${policy.serverName}-`);
    if (matchesServer && policy.allowedTools.has(toolName)) {
      if (policy.refuseAll()) {
        return { allow: false, toolName, isOwnMcpTool: true, refusedByPolicy: true };
      }
      return { allow: true, toolName, isOwnMcpTool: true, refusedByPolicy: false };
    }
  }

  const reportedName = normalizedName || 'unknown';
  return {
    allow: false,
    toolName: reportedName,
    isOwnMcpTool: false,
    refusedByPolicy: policy.refuseAll(),
  };
};

export const createAgyProvider = (authSourceDir?: string): AcpProviderAdapter => {
  const resolvedAuthSource = authSourceDir ?? resolve(homedir(), '.gemini', 'antigravity-cli');

  return {
    kind: 'agy',
    maxPromptBytes: AGY_MAX_PROMPT_BYTES,

    prepareWorkspace: async (endpoint: AcpEndpoint): Promise<string> => {
      const cwd = resolve(process.cwd(), endpoint.workspaceDir);
      await mkdir(cwd, { recursive: true });

      if (!hasExplicitDataDirFlag(endpoint.args)) {
        const appDataDir = resolve(cwd, AGY_DATA_ROOT_DIR, AGY_APP_DATA_SUBDIR);
        await mkdir(appDataDir, { recursive: true });
        await linkUserAuthFiles(appDataDir, resolvedAuthSource);
        await ensureIsolatedSettings(appDataDir);
      }

      return cwd;
    },

    buildSpawnSpec: (endpoint: AcpEndpoint, cwd: string): AcpSpawnSpec => ({
      command: endpoint.command,
      args: [
        'acp',
        ...(!hasExplicitDataDirFlag(endpoint.args)
          ? ['--gemini-dir', resolve(cwd, AGY_DATA_ROOT_DIR), '--app-data-dir', AGY_APP_DATA_SUBDIR]
          : []),
        ...(endpoint.processPerSession ? ['--process-per-session'] : []),
        ...endpoint.args,
      ],
      env: buildAcpSubprocessEnv(process.env, endpoint.env),
    }),

    buildMcpServerMeta: (): Record<string, unknown> => ({
      antigravity: {
        forceAllToolsEager: true,
      },
    }),

    buildSessionMeta: (
      systemPrompt: string,
      tools: readonly ToolSchema[],
      mcpServerName: string,
      capabilities: AcpAgentCapabilities,
    ): Record<string, unknown> | undefined => {
      const antigravity: Record<string, unknown> = {};
      if (capabilities.supportsSystemPromptAppend) {
        const trimmed = systemPrompt.trim();
        const guide = buildToolPolicyGuide(tools, mcpServerName);
        antigravity.systemPrompt = {
          append: trimmed.length > 0 ? `${trimmed}\n\n${guide}` : guide,
        };
      }
      if (tools.length > 0)
        antigravity.eagerMcpServers = [mcpServerName];
      return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
    },

    buildMcpInstructions: (tools: readonly ToolSchema[], mcpServerName: string): string => {
      const names = tools.map(t => `mcp_${mcpServerName}_${t.name}`).join(', ');
      return `Use ONLY these direct Cahciua MCP tools: ${names}. Never invoke Antigravity built-in host tools.`;
    },

    buildConfigOptions: (endpoint: AcpEndpoint): Array<{ configId: string; value: string }> => {
      const optionsList: Array<{ configId: string; value: string }> = [];
      if (endpoint.model) optionsList.push({ configId: 'model', value: endpoint.model });
      if (endpoint.thoughtLevel) optionsList.push({ configId: 'thought_level', value: endpoint.thoughtLevel });
      return optionsList;
    },
  };
};
