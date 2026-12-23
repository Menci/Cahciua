import { describe, expect, it } from 'vitest';

import {
  renderCandidateOutgoingMessageXml,
  renderImageToTextSystemPrompt,
  renderPrimaryColdCompactionPrompt,
  renderPrimaryCompactionSystemPrompt,
  renderPrimaryLiveCompactionPrompt,
  renderPrimarySystemPrompt,
  renderPrimaryVolatileTail,
  renderProbeDecisionQuestions,
  renderProbeSystemPrompt,
  renderProbeVolatileTail,
  renderSendGuardDecisionQuestions,
  renderSendGuardSystemPrompt,
  renderSendGuardVolatileTail,
  renderStickerPackSummarySystemPrompt,
  renderSubagentSystemPrompt,
} from './catalog';
import { parseDecisionQuestionsXml } from './decision-questions';

describe('prompts catalog spam moderation injection', () => {
  const base = {
    platform: 'telegram',
    chatId: '-100123',
    model: 'gpt-test',
    botUserId: '100',
    botUsername: 'testbot',
    systemFiles: [],
  };
  const probeBase = { ...base, probeModel: 'probe-test' };
  const guardBase = { ...base, guardModel: 'guard-test' };

  it('omits spam moderation instructions unless hasModeration is enabled', async () => {
    const primary = await renderPrimarySystemPrompt({ ...base, hasSubagents: false });
    const probe = await renderProbeSystemPrompt(probeBase);
    expect(primary).not.toContain('Group Spam Moderation');
    expect(probe).not.toContain('Group Spam Moderation');
  });

  it('injects mode-specific, group-agnostic moderation instructions when hasModeration is true', async () => {
    const primary = await renderPrimarySystemPrompt({
      ...base,
      hasSubagents: false,
      hasModeration: true,
    });
    const probe = await renderProbeSystemPrompt({ ...probeBase, hasModeration: true });

    expect(primary).toContain('## Group Spam Moderation');
    expect(primary).toContain('### Executing `ban_spammer` And Silent Cleanup');
    expect(primary).not.toContain('### Probe Evaluation For Spam Moderation');
    expect(primary).toContain('<a href="tg://user?id=USER_ID">');

    expect(probe).toContain('## Group Spam Moderation');
    expect(probe).toContain('### Probe Evaluation For Spam Moderation');
    expect(probe).not.toContain('### Executing `ban_spammer` And Silent Cleanup');
    expect(probe).not.toContain('decide(should_act');
  });

  it('renders cold and live primary compaction instructions distinctly via template', async () => {
    const compSys = await renderPrimaryCompactionSystemPrompt({
      model: 'gpt-test',
      botUserId: '100',
      botUsername: 'testbot',
    });
    expect(compSys).toContain('uid=100, @testbot');
    expect(compSys).toContain('myself="true"');

    const cold = await renderPrimaryColdCompactionPrompt({ model: 'gpt-test' });
    expect(cold).toContain('Compact the conversation above into a unified rolling summary');
    expect(cold).toContain('Standing context');
    expect(cold).not.toContain('Suspend normal chat roleplay');
    expect(cold).not.toContain('do not call any tools');

    const liveAnchored = await renderPrimaryLiveCompactionPrompt({
      model: 'gpt-test',
      anchor: {
        messageId: '42',
        timestampIso: '2026-12-16 00:00:00+08:00',
        senderName: 'Alice',
        snippet: 'next topic',
      },
    });
    expect(liveAnchored).toContain('Suspend normal chat roleplay and do not call any tools.');
    expect(liveAnchored).toContain('strictly BEFORE message id=42');
  });

  it('includes dated memory guidance, chatId#messageId citation requirement, and ASAP stale cleanup in primary prompt while exposing memory XML to probe', async () => {
    const primary = await renderPrimarySystemPrompt({ ...base, hasSubagents: false });
    const probe = await renderProbeSystemPrompt(probeBase);

    expect(primary).toContain('## Memory');
    expect(primary).toContain('Current chat ID: `-100123`');
    expect(primary).toContain('edit_memory');
    expect(primary).toContain('<chatId>#<messageId>');
    expect(primary).toContain('-100123#<messageId>');
    expect(primary).toContain('ASAP');
    expect(primary).toContain('<memory chars=');

    expect(probe).toContain('<memory chars=');
    expect(probe).not.toContain('## Memory');
  });

  it('exposes model to all prompts and probeModel/guardModel only to observer prompts, rendering .vto systemFiles while leaving plain .md verbatim', async () => {
    const systemFiles = [
      {
        filename: 'prompts/style.vto.md',
        content: 'primary={{ model }}|probe={{ probeModel ?? "none" }}|guard={{ guardModel ?? "none" }}',
      },
      {
        filename: 'prompts/literal.md',
        content: 'Keep literal {{ not_vento }} untouched.',
      },
    ];

    const primary = await renderPrimarySystemPrompt({ ...base, model: 'deepseek-v4.1-flash', systemFiles, hasSubagents: false });
    expect(primary).toContain('primary=deepseek-v4.1-flash|probe=none|guard=none');
    expect(primary).toContain('Keep literal {{ not_vento }} untouched.');

    const probe = await renderProbeSystemPrompt({
      ...base,
      model: 'deepseek-v4.1-flash',
      probeModel: 'gpt-6-luna-decisions',
      systemFiles,
      mode: 'decisions',
    });
    expect(probe).toContain('primary=deepseek-v4.1-flash|probe=gpt-6-luna-decisions|guard=none');

    const guard = await renderSendGuardSystemPrompt({
      ...base,
      model: 'deepseek-v4.1-flash',
      guardModel: 'gpt-6-luna-decisions',
      systemFiles,
      mode: 'decisions',
    });
    expect(guard).toContain('primary=deepseek-v4.1-flash|probe=none|guard=gpt-6-luna-decisions');
  });

  it('dispatches model-style.vto.md per model family for primary/send-guard and omits it cleanly during probe', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const modelStyleFile = {
      filename: 'prompts/model-style.vto.md',
      content: readFileSync(resolve(process.cwd(), 'prompts/model-style.vto.md'), 'utf8'),
    };

    const dsPrimary = await renderPrimarySystemPrompt({
      ...base,
      model: 'deepseek-v4.1-flash',
      systemFiles: [modelStyleFile],
      hasSubagents: false,
    });
    expect(dsPrimary).toContain('### Model calibration (DeepSeek)');
    expect(dsPrimary).toContain('Rhythm anchors');
    expect(dsPrimary).not.toContain('### Model calibration (Gemini');
    // Zero Pink-Elephant cliché terms in the DeepSeek calibration section.
    expect(dsPrimary).not.toContain('鱼八股');
    expect(dsPrimary).not.toContain('认栽');

    const carbonPrimary = await renderPrimarySystemPrompt({
      ...base,
      model: 'gemini-4-carbon',
      systemFiles: [modelStyleFile],
      hasSubagents: false,
    });
    expect(carbonPrimary).toContain('### Model calibration (Gemini Carbon)');
    expect(carbonPrimary).not.toContain('### Model calibration (DeepSeek)');

    const neonPrimary = await renderPrimarySystemPrompt({
      ...base,
      model: 'gemini-4-neon',
      systemFiles: [modelStyleFile],
      hasSubagents: false,
    });
    expect(neonPrimary).toContain('### Model calibration (Gemini Neon)');

    const hydrogenPrimary = await renderPrimarySystemPrompt({
      ...base,
      model: 'gemini-4-hydrogen',
      systemFiles: [modelStyleFile],
      hasSubagents: false,
    });
    expect(hydrogenPrimary).toContain('### Model calibration (Gemini Hydrogen)');

    const kimiPrimary = await renderPrimarySystemPrompt({
      ...base,
      model: 'kimi-k3.1-pro',
      systemFiles: [modelStyleFile],
      hasSubagents: false,
    });
    expect(kimiPrimary).toContain('### Model calibration (Kimi Pro)');

    const minimaxPrimary = await renderPrimarySystemPrompt({
      ...base,
      model: 'minimax-m4',
      systemFiles: [modelStyleFile],
      hasSubagents: false,
    });
    expect(minimaxPrimary).toContain('### Model calibration (MiniMax)');

    const probe = await renderProbeSystemPrompt({
      ...base,
      model: 'deepseek-v4.1-flash',
      probeModel: 'gpt-6-luna-decisions',
      systemFiles: [modelStyleFile],
      mode: 'decisions',
    });
    expect(probe).not.toContain('prompts/model-style.vto.md');
    expect(probe).not.toContain('### Model calibration');

    const guard = await renderSendGuardSystemPrompt({
      ...base,
      model: 'deepseek-v4.1-flash',
      guardModel: 'gpt-6-luna-decisions',
      systemFiles: [modelStyleFile],
      mode: 'decisions',
    });
    expect(guard).toContain('### Model calibration (DeepSeek)');
  });

  it('interpolates sticker pack metadata into eager summary and contact-sheet image-to-text prompts', async () => {
    const summaryPrompt = await renderStickerPackSummarySystemPrompt({
      model: 'vision-test',
      packId: 'cat_pack',
      title: 'Cute Cats',
      stickerCount: 26,
      animatedCount: 2,
    });
    expect(summaryPrompt).toContain('Cute Cats');

    const probe = await renderProbeSystemPrompt(probeBase);
    expect(probe).toContain('<sticker-packs ');
    expect(probe).toContain('<sticker-pack-updated ');
    expect(probe).not.toContain('view_sticker_pack');

    const sheetPrompt = await renderImageToTextSystemPrompt({
      model: 'vision-test',
      meta: {
        kind: 'sticker_pack',
        packId: 'cat_pack',
        title: 'Cute Cats',
        page: 1,
        pageCount: 2,
        stickerNumbers: [1, 2, 3],
      },
    });
    expect(sheetPrompt).toContain('page 1/2');
    expect(sheetPrompt).toContain('#1, #2, #3');
  });

  it('parses probe and send-guard XML decision questions and renders observer modes cleanly', async () => {
    const probeWithoutMod = await renderProbeDecisionQuestions({
      model: 'gpt-test',
      probeModel: 'probe-test',
      botUsername: 'CahciuaBot',
      hasModeration: false,
    });
    expect(probeWithoutMod.map(q => q.name)).toEqual([
      'directly_engaged',
      'chatbot_reply_expected',
      'directed_to_other_person',
      'should_stay_silent',
      'sticker_cue',
      'should_echo',
    ]);
    expect(probeWithoutMod.every(q => q.type === 'predicate')).toBe(true);
    expect(probeWithoutMod[0]!.instructions).toContain('`@CahciuaBot`');
    expect(probeWithoutMod[1]!.instructions).toContain('`@CahciuaBot`');
    const probeWithMod = await renderProbeDecisionQuestions({
      model: 'gpt-test',
      probeModel: 'probe-test',
      hasModeration: true,
    });
    expect(probeWithMod.map(q => q.name)).toContain('spam_moderation_needed');
    expect(probeWithMod[0]!.instructions).not.toContain('@CahciuaBot');

    const guardQuestions = await renderSendGuardDecisionQuestions({
      model: 'gpt-test',
      guardModel: 'guard-test',
      botUsername: 'CahciuaBot',
      hasModeration: true,
    });
    expect(guardQuestions.map(q => q.name)).toEqual([
      'prohibited_or_unsafe_content',
      'defensive_writing_or_hedging',
      'ai_assistant_tone_or_cliches',
      'unsolicited_wall_of_text',
      'unsolicited_nitpick_or_correction',
      'redundant_or_turn_stealing',
    ]);
    expect(guardQuestions.every(q => q.type === 'predicate')).toBe(true);
    expect(guardQuestions[1]!.instructions).toContain('Judge the wording of `<candidate-outgoing-message>` only.');
    expect(guardQuestions[4]!.criteria?.no).toContain('`@CahciuaBot`');
    expect(guardQuestions[5]!.instructions).toContain('`@CahciuaBot`');

    const guardQuestionsNoUsername = await renderSendGuardDecisionQuestions({
      model: 'gpt-test',
      guardModel: 'guard-test',
      hasModeration: false,
    });
    expect(guardQuestionsNoUsername[4]!.criteria?.no).not.toContain('@CahciuaBot');
    expect(guardQuestionsNoUsername[5]!.instructions).not.toContain('@CahciuaBot');

    const probeDecSys = await renderProbeSystemPrompt({ ...probeBase, mode: 'decisions', hasModeration: true });
    expect(probeDecSys).not.toContain('Respond with ONLY a raw JSON object');
    expect(probeDecSys).toContain('spam_moderation_needed');

    const probeDecTail = await renderProbeVolatileTail({
      model: 'gpt-test',
      probeModel: 'probe-test',
      nowMs: 1_700_000_000_000,
      utcOffsetMin: 480,
      activeTasks: [],
      activeSubagents: [],
      mode: 'decisions',
    });
    expect(probeDecTail).not.toContain('raw JSON object');

    const primaryPlainTail = await renderPrimaryVolatileTail({
      model: 'gpt-test',
      nowMs: 1_700_000_000_000,
      utcOffsetMin: 480,
      activeTasks: [],
      activeSubagents: [],
      trigger: { kind: 'probe' },
    });
    expect(primaryPlainTail).not.toContain('Hint:');
    expect(primaryPlainTail).not.toContain('playful moment');

    const primaryStickerTail = await renderPrimaryVolatileTail({
      model: 'gpt-test',
      nowMs: 1_700_000_000_000,
      utcOffsetMin: 480,
      activeTasks: [{
        cellId: '3',
        startedAtMs: 1_699_999_990_000,
        preview: 'const out = await tools.bash({ command: "pnpm test" });',
        activeTools: ['bash'],
      }],
      activeSubagents: [],
      trigger: { kind: 'probe', encourageSticker: true },
    });
    expect(primaryStickerTail).not.toContain('Hint:');
    expect(primaryStickerTail).toContain('playful moment where replying with a fitting sticker');
    expect(primaryStickerTail).toContain('cell #3 running 10s [awaiting: bash]:');

    const primaryEchoTail = await renderPrimaryVolatileTail({
      model: 'gpt-test',
      nowMs: 1_700_000_000_000,
      utcOffsetMin: 480,
      activeTasks: [],
      activeSubagents: [],
      trigger: { kind: 'probe', encourageEcho: true },
    });
    expect(primaryEchoTail).toContain('forward_messages');
    expect(primaryEchoTail).toContain('echoing a recent message');

    const primarySys = await renderPrimarySystemPrompt({ ...base, hasSubagents: false });
    expect(primarySys).toContain('### Referencing & forwarding messages');
    expect(primarySys).toContain('forward_messages');
    expect(primarySys).not.toContain('### Delegating heavy work to subagents');

    const primaryWithSubagents = await renderPrimarySystemPrompt({ ...base, hasSubagents: true });
    expect(primaryWithSubagents).toContain('### Delegating heavy work to subagents');
    expect(primaryWithSubagents).toContain('Verify before reporting');
    expect(primaryWithSubagents).toContain('without mentioning internal subagent mechanics');

    const subagentSys = await renderSubagentSystemPrompt({
      agentPath: '/root/worker',
      parentPath: '/root',
      depth: 1,
      maxDepth: 3,
      model: 'gpt-test',
    });
    expect(subagentSys).toContain('Make reports concise and directly verifiable');

    const guardLlmSys = await renderSendGuardSystemPrompt({ ...guardBase, mode: 'llm', hasModeration: true });
    expect(guardLlmSys).toContain('<candidate-outgoing-message>');
    expect(guardLlmSys).toContain('"allow": true');
    expect(guardLlmSys).toContain('Send Guard Rules For Spam Moderation');

    const guardDecTail = await renderSendGuardVolatileTail({
      model: 'gpt-test',
      guardModel: 'guard-test',
      nowMs: 1_700_000_000_000,
      utcOffsetMin: 480,
      activeTasks: [],
      activeSubagents: [],
      mode: 'decisions',
      draft: {
        text: 'Hello <b>world</b>',
        replyToMessageId: '42',
        attachments: [{ type: 'document', path: '/tmp/a.txt', fileName: 'report.txt' }],
      },
    });
    expect(guardDecTail).toContain('<candidate-outgoing-message reply-to="42">');
    expect(guardDecTail).toContain('Hello &lt;b&gt;world&lt;/b&gt;');
    expect(guardDecTail).toContain('<attachment type="document" name="report.txt"/>');
    expect(guardDecTail).not.toContain('raw JSON object');

    expect(renderCandidateOutgoingMessageXml({
      text: 'haha',
      animation: { sourceMessageId: '88' },
    })).toContain('<animation source-message-id="88"/>');

    expect(() => parseDecisionQuestionsXml('<questions><predicate name="a"><instructions>ok</instructions><yes>y</yes></predicate></questions>'))
      .toThrow(/both <yes> and <no>/);
    expect(() => parseDecisionQuestionsXml('<questions><choice name="a"><instructions>ok</instructions></choice></questions>'))
      .toThrow(/Unexpected question element <choice>/);
  });
});
