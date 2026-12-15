import { lstat, mkdir, readFile, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import type { ToolSchema } from '@cahciua/contracts';

import type { AcpEndpoint } from './index';

// AGY silently tail-truncates single session/prompt text payloads at >= 191,579 UTF-8 bytes.
export const AGY_MAX_PROMPT_BYTES = 176_000;
const AGY_AGENT_NAME = 'cahciua';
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
  buildSessionMeta: (
    systemPrompt: string,
    tools: readonly ToolSchema[],
    mcpServerName: string,
  ) => Record<string, unknown>;
  buildMcpInstructions: (tools: readonly ToolSchema[], mcpServerName: string) => string;
  buildConfigOptions: (endpoint: AcpEndpoint) => Array<{ configId: string; value: string }>;
}

/**
 * Filters `sourceEnv` through an explicit OS/runtime allowlist so host secrets
 * never leak into `--dangerously-skip-permissions` ACP child processes.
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

const CAHCIUA_AGENT_MD = `---
name: ${AGY_AGENT_NAME}
description: Cahciua Telegram group-chat agent
tools: []
excludeDefaultComponents: true
mainAgent: true
subagent: false
---

Follow the system instructions and MCP tool reference provided for this session.
`;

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

const buildToolGuide = (tools: readonly ToolSchema[], mcpServerName: string): string => {
  const lines: string[] = [
    '## Tool Invocation (MCP)',
    '',
    `All chat tools are served by the MCP server named \`${mcpServerName}\`.`,
    'Invoke them directly via `call_mcp_tool` with:',
    `- \`ServerName\`: \`"${mcpServerName}"\``,
    '- `ToolName`: one of the tool names listed below',
    '- `Arguments`: a JSON object matching that tool\'s schema below',
    '',
    'Every available tool schema is already provided below. Never call AGY\'s built-in `manage_task`, `list_resources`, or `read_resource` tools, and never attempt to read external schema files; to manage background commands, invoke the MCP `manage_task` tool below through `call_mcp_tool`.',
    '',
    '### Available tools',
  ];

  for (const tool of tools) {
    lines.push(`- \`${tool.name}\`: ${tool.description}`);
    lines.push(`  Schema: \`${JSON.stringify(tool.parameters)}\``);
  }

  return lines.join('\n');
};

export const createAgyProvider = (authSourceDir?: string): AcpProviderAdapter => {
  const resolvedAuthSource = authSourceDir ?? resolve(homedir(), '.gemini', 'antigravity-cli');

  return {
    kind: 'agy',
    maxPromptBytes: AGY_MAX_PROMPT_BYTES,

    prepareWorkspace: async (endpoint: AcpEndpoint): Promise<string> => {
      const cwd = resolve(process.cwd(), endpoint.workspaceDir);
      const agentDir = resolve(cwd, '.agents', 'agents', AGY_AGENT_NAME);
      const agentFile = resolve(agentDir, 'agent.md');
      await mkdir(agentDir, { recursive: true });

      let existing: string | undefined;
      try {
        existing = await readFile(agentFile, 'utf8');
      } catch (error) {
        if (!isEnoent(error)) throw error;
        existing = undefined;
      }
      if (existing !== CAHCIUA_AGENT_MD)
        await writeFile(agentFile, CAHCIUA_AGENT_MD, 'utf8');

      if (!hasExplicitDataDirFlag(endpoint.args)) {
        const appDataDir = resolve(cwd, AGY_DATA_ROOT_DIR, AGY_APP_DATA_SUBDIR);
        await mkdir(appDataDir, { recursive: true });
        await linkUserAuthFiles(appDataDir, resolvedAuthSource);
      }

      return cwd;
    },

    buildSpawnSpec: (endpoint: AcpEndpoint, cwd: string): AcpSpawnSpec => ({
      command: endpoint.command,
      args: [
        'acp',
        '--agent',
        AGY_AGENT_NAME,
        '--include-default-customizations=false',
        '--dangerously-skip-permissions',
        ...(!hasExplicitDataDirFlag(endpoint.args)
          ? ['--gemini-dir', resolve(cwd, AGY_DATA_ROOT_DIR), '--app-data-dir', AGY_APP_DATA_SUBDIR]
          : []),
        ...(endpoint.processPerSession ? ['--process-per-session'] : []),
        ...endpoint.args,
      ],
      env: buildAcpSubprocessEnv(process.env, endpoint.env),
    }),

    buildSessionMeta: (
      systemPrompt: string,
      tools: readonly ToolSchema[],
      mcpServerName: string,
    ): Record<string, unknown> => ({
      antigravity: {
        systemPrompt: {
          append: tools.length > 0
            ? `${systemPrompt.trim()}\n\n${buildToolGuide(tools, mcpServerName)}`
            : systemPrompt.trim(),
        },
      },
    }),

    buildMcpInstructions: (tools: readonly ToolSchema[], mcpServerName: string): string => {
      const names = tools.map(t => t.name).join(', ');
      return `Invoke Cahciua chat tools via call_mcp_tool(ServerName="${mcpServerName}", ToolName=..., Arguments=...). Available tools: ${names}. All schemas are already provided in the session system instructions.`;
    },

    buildConfigOptions: (endpoint: AcpEndpoint): Array<{ configId: string; value: string }> => {
      const optionsList: Array<{ configId: string; value: string }> = [];
      if (endpoint.model) optionsList.push({ configId: 'model', value: endpoint.model });
      if (endpoint.thoughtLevel) optionsList.push({ configId: 'thought_level', value: endpoint.thoughtLevel });
      return optionsList;
    },
  };
};
