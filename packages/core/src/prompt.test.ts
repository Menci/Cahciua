import { describe, expect, it } from 'vitest';

import {
  renderCompactionSystemPrompt,
  renderCompactionUserInstruction,
  renderPrimaryLateBindingPrompt,
  renderPrimarySystemPrompt,
  renderProbeLateBindingPrompt,
  renderProbeSystemPrompt,
  renderSubagentSystemPrompt,
} from './prompt';

// Prose prompt templates (`system.vto.md`, `subagent-system.vto.md`, etc.)
// are intentionally flexible in wording, so tests verify compilation, parameter
// interpolation, and verbatim preservation of raw Markdown and embedded
// XML/HTML. `late-binding.vto.md` has structured status lines asserted on
// formatted output.

const expectCompiled = (rendered: string) => {
  expect(rendered.trim().length).toBeGreaterThan(0);
  expect(rendered).not.toContain('{{');
  expect(rendered).not.toContain('}}');
};

const SYSTEM_PROPS = { modelName: 'test-model', chatId: '-1001234567890' };

describe.each([true, false])('late-binding.vto.md primary replySuggested=%s', replySuggested => {
  it('renders terse status envelope with probeReason', async () => {
    const rendered = await renderPrimaryLateBindingPrompt({
      timeNow: '2026-09-30T00:00:00Z',
      replySuggested,
      activeBackgroundTasks: [],
      activeSubagents: [],
      probeReason: 'check message 1',
    });
    expectCompiled(rendered);
    expect(rendered).toBe(
      `[2026-09-30T00:00:00Z] ${replySuggested ? 'reply_suggested' : 'reply_optional'}\nHint: check message 1`,
    );
  });
});

describe('late-binding.vto.md active task and subagent summaries', () => {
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
      replySuggested: false,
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
      replySuggested: false,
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
      replySuggested: false,
      interruptReason: 'restart',
      activeBackgroundTasks: [],
      activeSubagents: [],
    });
    expect(restarted).toContain('process restarted mid-turn');
  });
});

describe('subagent-system.vto.md', () => {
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

describe('system and compaction prompts', () => {
  it('renders primary and probe system prompts with stripped supergroup deep-link prefix', async () => {
    const primary = await renderPrimarySystemPrompt(SYSTEM_PROPS);
    expectCompiled(primary);
    expect(primary).toContain('<a href="https://t.me/c/1234567890/<messageId>">Clickable Text</a>');
    expect(primary).toBe(await renderPrimarySystemPrompt({ ...SYSTEM_PROPS, currentChannel: 'telegram' }));

    const probe = await renderProbeSystemPrompt(SYSTEM_PROPS);
    expectCompiled(probe);

    const sa1 = await renderSubagentSystemPrompt({ subagentId: 'sa-1', modelName: 'gpt-5' });
    const sa2 = await renderSubagentSystemPrompt({ subagentId: 'sa-1', modelName: 'gpt-5', preset: '' });
    expect(sa1).toBe(sa2);

    expectCompiled(await renderCompactionSystemPrompt());
    expectCompiled(await renderCompactionUserInstruction());
  });

  it('injects mode-specific spam moderation prompt only when hasModeration is true', async () => {
    const primaryOff = await renderPrimarySystemPrompt(SYSTEM_PROPS);
    const probeOff = await renderProbeSystemPrompt(SYSTEM_PROPS);
    expect(primaryOff).not.toContain('## Group Spam Moderation');
    expect(probeOff).not.toContain('## Group Spam Moderation');

    const primaryOn = await renderPrimarySystemPrompt({ ...SYSTEM_PROPS, hasModeration: true });
    const probeOn = await renderProbeSystemPrompt({ ...SYSTEM_PROPS, hasModeration: true });
    expectCompiled(primaryOn);
    expectCompiled(probeOn);

    expect(primaryOn).toContain('## Group Spam Moderation');
    expect(primaryOn).toContain('### Executing `ban_spammer` And Silent Cleanup');
    expect(primaryOn).not.toContain('### Probe Evaluation For Spam Moderation');

    expect(probeOn).toContain('## Group Spam Moderation');
    expect(probeOn).toContain('### Probe Evaluation For Spam Moderation');
    expect(probeOn).not.toContain('### Executing `ban_spammer` And Silent Cleanup');
  });
});

describe('systemFiles raw Markdown preservation', () => {
  it('preserves multiline Markdown, lists, dollar amounts, and XML tags verbatim in both modes', async () => {
    const sample = [
      '## Style rules',
      '',
      '* Price is $10 (not $&).',
      '* Keep **bold** intact.',
      '* Literal braces: {{ not_evaluated }}',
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
    }
  });
});
