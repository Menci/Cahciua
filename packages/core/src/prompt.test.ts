import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { renderMarkdownString } from '@velin-dev/core-vue';
import { describe, expect, it } from 'vitest';

import {
  renderPrimaryLateBindingPrompt,
  renderPrimarySystemPrompt,
  renderProbeLateBindingPrompt,
  renderProbeSystemPrompt,
  renderSubagentSystemPrompt,
} from './prompt';

// Prose prompt templates (`system.velin.md`, `subagent-system.velin.md`, etc.)
// are intentionally flexible in wording, so tests verify compilation, dynamic
// prop interpolation, and custom XML prompt tag preservation across Markdown
// conversion (https://github.com/moeru-ai/velin/pull/62). `late-binding.velin.md`
// has a machine-structured contract and is asserted on its formatted output.

// basePath must be a file (not directory) so createRequire resolves pnpm's node_modules
const basePath = resolve(__dirname, '../../../package.json');

const renderTemplate = async (name: string, data: Record<string, unknown> = {}) => {
  const template = readFileSync(resolve(__dirname, `../../../prompts/${name}`), 'utf-8');
  const { rendered } = await renderMarkdownString(template, data, basePath);
  return rendered;
};

// A template compiles successfully when it renders non-empty text and leaves no
// Vue template syntax behind in the output.
const expectCompiled = (rendered: string) => {
  expect(rendered.trim().length).toBeGreaterThan(0);
  expect(rendered).not.toContain('v-if=');
  expect(rendered).not.toContain('v-for=');
  expect(rendered).not.toContain('v-else');
  expect(rendered).not.toContain('defineProps');
};

const MODES = ['primary', 'probe'] as const;
const SYSTEM_PROPS = { modelName: 'test-model', chatId: '-1001234567890' };

// Templates compile in both modes
describe.each(MODES)('system.velin.md (mode=%s)', mode => {
  it('compiles', async () => {
    expectCompiled(await renderTemplate('system.velin.md', { mode, ...SYSTEM_PROPS }));
  });
});

describe.each(MODES)('late-binding.velin.md (mode=%s)', mode => {
  it('compiles', async () => {
    expectCompiled(await renderTemplate('late-binding.velin.md', { mode, timeNow: '2026-09-30T00:00:00Z' }));
  });
});

describe.each([true, false])('late-binding.velin.md primary mustSendMessage=%s', mustSendMessage => {
  it('renders terse status envelope with probeReason', async () => {
    const rendered = await renderPrimaryLateBindingPrompt({
      timeNow: '2026-09-30T00:00:00Z',
      mustSendMessage,
      activeBackgroundTasks: [],
      activeSubagents: [],
      probeReason: 'check message 1',
    });
    expectCompiled(rendered);
    expect(rendered).toBe(
      `[2026-09-30T00:00:00Z] ${mustSendMessage ? 'reply_required' : 'reply_optional'}\nHint: check message 1`,
    );
  });
});

describe('late-binding.velin.md active task and subagent summaries', () => {
  it('formats active tasks as compact single lines with raw integer bytes and 60-char command truncation', async () => {
    const longCommand = `echo   hello\n\tworld   ${'x'.repeat(70)}`;
    const expectedPrefix = `echo hello world ${'x'.repeat(43)}...`;

    const tasks = [
      {
        id: 1,
        command: 'pnpm test:run',
        startedMs: 100_000,
        timeoutMs: 300_000,
        lines: 120,
        bytes: 8432,
      },
      {
        id: 2,
        command: longCommand,
        intention: 'run long job',
        startedMs: 105_000,
        timeoutMs: 60_000,
        lines: 5,
        bytes: 1024,
      },
    ];

    const primary = await renderPrimaryLateBindingPrompt({
      timeNow: '2026-09-30T12:00:00+08:00',
      nowMs: 112_000,
      mustSendMessage: false,
      interruptReason: 'new_messages',
      probeReason: 'task update',
      activeBackgroundTasks: tasks,
      activeSubagents: [],
    });

    expect(primary).toBe([
      '[2026-09-30T12:00:00+08:00] reply_optional',
      'Hint: task update',
      'Interrupted: new messages arrived mid-turn.',
      'Background tasks:',
      '- #1 running 12s/300s (120 lines, 8432 bytes): `pnpm test:run`',
      `- #2 running 7s/60s (5 lines, 1024 bytes) [run long job]: \`${expectedPrefix}\``,
    ].join('\n'));

    const probe = await renderProbeLateBindingPrompt({
      timeNow: '2026-09-30T12:00:00+08:00',
      nowMs: 112_000,
      activeBackgroundTasks: tasks,
      activeSubagents: [],
    });
    expect(probe).toContain('Background tasks:');
    expect(probe).toContain('- #1 running 12s/300s (120 lines, 8432 bytes): `pnpm test:run`');
    expect(probe).toContain(`- #2 running 7s/60s (5 lines, 1024 bytes) [run long job]: \`${expectedPrefix}\``);
  });

  it('formats active and idle subagents as compact single lines in primary and probe envelopes', async () => {
    const longTask = `Analyze   build   logs\nand summarize   ${'y'.repeat(70)}`;
    const expectedTask = `Analyze build logs and summarize ${'y'.repeat(27)}...`;
    const subagents = [
      {
        subagentId: 'sa-1',
        status: 'running' as const,
        preset: 'research',
        backend: 'llm:gpt-5',
        task: 'Find TypeScript 5.8 release notes',
        updatedAt: 95_000,
        startedAt: 100_000,
        currentTool: 'web_search',
        toolCallCount: 3,
      },
      {
        subagentId: 'sa-2',
        status: 'idle' as const,
        backend: 'acp:agy/claude-sonnet',
        task: longTask,
        updatedAt: 105_000,
      },
      {
        subagentId: 'sa-3',
        status: 'running' as const,
        backend: 'llm:gpt-5',
        task: 'Verify patch',
        updatedAt: 100_000,
        startedAt: 108_000,
        lastTool: 'read_old_messages',
        toolCallCount: 1,
      },
    ];

    const primary = await renderPrimaryLateBindingPrompt({
      timeNow: '2026-09-30T12:00:00+08:00',
      nowMs: 112_000,
      mustSendMessage: false,
      activeBackgroundTasks: [],
      activeSubagents: subagents,
    });
    expect(primary).toBe([
      '[2026-09-30T12:00:00+08:00] reply_optional',
      'Subagents:',
      '- sa-1 running 12s [research] (llm:gpt-5, tool: web_search, 3 tools): Find TypeScript 5.8 release notes',
      `- sa-2 idle 7s (acp:agy/claude-sonnet): ${expectedTask}`,
      '- sa-3 running 4s (llm:gpt-5, last: read_old_messages, 1 tool): Verify patch',
    ].join('\n'));

    const probe = await renderProbeLateBindingPrompt({
      timeNow: '2026-09-30T12:00:00+08:00',
      nowMs: 112_000,
      activeBackgroundTasks: [],
      activeSubagents: subagents,
    });
    expect(probe).toContain('Subagents:');
    expect(probe).toContain('- sa-1 running 12s [research] (llm:gpt-5, tool: web_search, 3 tools): Find TypeScript 5.8 release notes');
    expect(probe).toContain(`- sa-2 idle 7s (acp:agy/claude-sonnet): ${expectedTask}`);
    expect(probe).toContain('- sa-3 running 4s (llm:gpt-5, last: read_old_messages, 1 tool): Verify patch');

    const restarted = await renderPrimaryLateBindingPrompt({
      timeNow: '2026-09-30T12:00:00+08:00',
      mustSendMessage: false,
      interruptReason: 'restart',
      activeBackgroundTasks: [],
      activeSubagents: [],
    });
    expect(restarted).toContain('process restarted mid-turn');
  });
});

describe('subagent-system.velin.md', () => {
  it('compiles cleanly with interpolated runtime props and preserves <mailbox-message> tags', async () => {
    const rendered = await renderSubagentSystemPrompt({
      subagentId: 'sa-1',
      modelName: 'gpt-5',
      preset: 'research',
    });
    expectCompiled(rendered);
    expect(rendered).toContain('sa-1');
    expect(rendered).toContain('gpt-5');
    expect(rendered).toContain('research');
    expect(rendered).toContain('<mailbox-message');
  });
});

// Remaining prompt templates compile
describe.each([
  'compaction-system.velin.md',
  'compaction-late-binding.velin.md',
  'image-to-text-system.velin.md',
])('%s', name => {
  it('compiles', async () => {
    expectCompiled(await renderTemplate(name));
  });
});

describe('animation-to-text-system.velin.md', () => {
  it('compiles across animation, sticker, and static/animated custom_emoji kinds', async () => {
    for (const props of [
      { kind: 'animation', frameCount: 4, duration: 3, frameTimestamps: '0.0s, 1.0s', caption: 'funny cat' },
      { kind: 'sticker', frameCount: 3, stickerSetName: 'CatsPack', emoji: '🐱', duration: 2 },
      { kind: 'custom_emoji', isAnimated: false, fallbackEmoji: '😎', stickerSetName: 'CoolPack' },
      { kind: 'custom_emoji', isAnimated: true, frameCount: 5, fallbackEmoji: '🎉', frameTimestamps: '0.0s, 0.5s' },
    ]) {
      expectCompiled(await renderTemplate('animation-to-text-system.velin.md', props));
    }
  });
});

// Custom XML prompt tags survive Markdown conversion
// Custom XML-style prompt tags used to be silently dropped during the
// HTML-to-Markdown conversion, losing their attributes and structure.
describe('custom XML prompt tags are preserved (regression #62)', () => {
  // Tags used directly in the primary template body.
  const PRIMARY_MARKERS = [
    '<example>', '</example>',
    '<suppose>', '</suppose>',
    '<bad-example>', '</bad-example>',
    '<good-example>', '</good-example>',
    '<explanation>', '</explanation>',
  ];

  // XML examples shared by both modes (the "Chatlog format" fences).
  const SHARED_MARKERS = [
    '<message id=', '</message>',
    '<message-edited ', '</message-edited>',
    '<message-deleted ',
    '<in-reply-to ', '</in-reply-to>',
    '<event ',
    '<custom-emoji ', '</custom-emoji>',
    '<sticker ', '</sticker>',
    '<image ', '</image>',
    '<attachment ',
    '<runtime-event ', '</runtime-event>',
  ];

  const expectMarkers = (rendered: string, markers: string[]) => {
    for (const marker of markers)
      expect(rendered, `missing custom tag marker: ${marker}`).toContain(marker);
  };

  it('keeps tags in the primary system prompt', async () => {
    const rendered = await renderTemplate('system.velin.md', { mode: 'primary', ...SYSTEM_PROPS });
    expectMarkers(rendered, [...PRIMARY_MARKERS, ...SHARED_MARKERS]);
    expect(rendered).toContain('<a href="https://t.me/c/1234567890/<messageId>">Clickable Text</a>');
  });

  it('keeps shared tags in the probe system prompt', async () => {
    const rendered = await renderTemplate('system.velin.md', { mode: 'probe', ...SYSTEM_PROPS });
    expectMarkers(rendered, SHARED_MARKERS);
  });
});

describe('systemFiles raw Markdown preservation', () => {
  it('preserves multiline Markdown, lists, dollar amounts, and XML tags verbatim in both modes', async () => {
    const sample = [
      '## Style rules',
      '',
      '* Price is $10 (not $&).',
      '* Keep **bold** intact.',
      '',
      '<example>',
      '  <suppose>A asks B.</suppose>',
      '  <good-example>Stay silent.</good-example>',
      '</example>',
    ].join('\n');

    for (const render of [renderPrimarySystemPrompt, renderProbeSystemPrompt]) {
      const rendered = await render({
        ...SYSTEM_PROPS,
        systemFiles: [{ filename: 'style-enforcements.md', content: `${sample}\n` }],
      });
      expect(rendered).toContain(sample);
      expect(rendered).not.toContain('\\<example>');
    }
  });
});
