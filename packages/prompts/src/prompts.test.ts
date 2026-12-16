import { describe, expect, it } from 'vitest';

import {
  renderCandidateOutgoingMessageXml,
  renderImageToTextSystemPrompt,
  renderPrimaryColdCompactionPrompt,
  renderPrimaryLiveCompactionPrompt,
  renderPrimarySystemPrompt,
  renderProbeDecisionQuestions,
  renderProbeSystemPrompt,
  renderProbeVolatileTail,
  renderSendGuardDecisionQuestions,
  renderSendGuardSystemPrompt,
  renderSendGuardVolatileTail,
  renderStickerPackSummarySystemPrompt,
} from './catalog';
import { parseDecisionQuestionsXml } from './decision-questions';

describe('prompts catalog spam moderation injection', () => {
  const base = {
    platform: 'telegram',
    chatId: '-100123',
    botUserId: '100',
    botUsername: 'testbot',
    systemFiles: [],
  };

  it('omits spam moderation instructions unless hasModeration is enabled', async () => {
    const primary = await renderPrimarySystemPrompt({ ...base, modelName: 'gpt-test', hasSubagents: false });
    const probe = await renderProbeSystemPrompt(base);
    expect(primary).not.toContain('Group Spam Moderation');
    expect(probe).not.toContain('Group Spam Moderation');
  });

  it('injects mode-specific, group-agnostic moderation instructions when hasModeration is true', async () => {
    const primary = await renderPrimarySystemPrompt({
      ...base,
      modelName: 'gpt-test',
      hasSubagents: false,
      hasModeration: true,
    });
    const probe = await renderProbeSystemPrompt({ ...base, hasModeration: true });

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
    const cold = await renderPrimaryColdCompactionPrompt();
    expect(cold).toContain('Summarize the conversation above.');
    expect(cold).not.toContain('Suspend normal chat roleplay');
    expect(cold).not.toContain('DO NOT call any tools');

    const liveAnchored = await renderPrimaryLiveCompactionPrompt({
      messageId: '42',
      timestampIso: '2026-12-16 00:00:00+08:00',
      senderName: 'Alice',
      snippet: 'next topic',
    });
    expect(liveAnchored).toContain('Suspend normal chat roleplay and DO NOT call any tools.');
    expect(liveAnchored).toContain('strictly BEFORE message id=42');
  });

  it('includes dated memory guidance and ASAP stale cleanup in primary prompt while exposing memory XML to probe', async () => {
    const primary = await renderPrimarySystemPrompt({ ...base, modelName: 'gpt-test', hasSubagents: false });
    const probe = await renderProbeSystemPrompt(base);

    expect(primary).toContain('## Memory');
    expect(primary).toContain('edit_memory');
    expect(primary).toContain('ASAP');
    expect(primary).toContain('<memory chars=');

    expect(probe).toContain('<memory chars=');
    expect(probe).not.toContain('## Memory');
  });

  it('interpolates sticker pack metadata into eager summary and contact-sheet image-to-text prompts', async () => {
    const summaryPrompt = await renderStickerPackSummarySystemPrompt({
      packId: 'cat_pack',
      title: 'Cute Cats',
      stickerCount: 26,
      animatedCount: 2,
    });
    expect(summaryPrompt).toContain('Cute Cats');

    const probe = await renderProbeSystemPrompt(base);
    expect(probe).toContain('<sticker-packs ');
    expect(probe).toContain('<sticker-pack-updated ');
    expect(probe).not.toContain('view_sticker_pack');

    const sheetPrompt = await renderImageToTextSystemPrompt({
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
    const probeWithoutMod = await renderProbeDecisionQuestions({ hasModeration: false });
    expect(probeWithoutMod.map(q => q.name)).toEqual([
      'directly_addressed',
      'continuing_bot_thread',
      'about_this_chatbot',
      'chatbot_reply_expected',
      'directed_to_other_person',
      'pending_or_requested_task',
      'should_stay_silent',
    ]);
    expect(probeWithoutMod.every(q => q.type === 'predicate')).toBe(true);
    const probeWithMod = await renderProbeDecisionQuestions({ hasModeration: true });
    expect(probeWithMod.map(q => q.name)).toContain('spam_moderation_needed');

    const guardQuestions = await renderSendGuardDecisionQuestions({ hasModeration: true });
    expect(guardQuestions.map(q => q.name)).toEqual([
      'prohibited_or_unsafe_content',
      'defensive_writing_or_hedging',
      'ai_assistant_tone_or_cliches',
      'format_or_leak_defect',
      'unsolicited_wall_of_text',
      'uninvited_or_redundant',
    ]);
    expect(guardQuestions.every(q => q.type === 'predicate')).toBe(true);

    const probeDecSys = await renderProbeSystemPrompt({ ...base, mode: 'decisions', hasModeration: true });
    expect(probeDecSys).not.toContain('Respond with ONLY a raw JSON object');
    expect(probeDecSys).toContain('spam_moderation_needed');

    const probeDecTail = await renderProbeVolatileTail({
      nowMs: 1_700_000_000_000,
      utcOffsetMin: 480,
      activeTasks: [],
      activeSubagents: [],
      mode: 'decisions',
    });
    expect(probeDecTail).not.toContain('raw JSON object');

    const guardLlmSys = await renderSendGuardSystemPrompt({ ...base, mode: 'llm', hasModeration: true });
    expect(guardLlmSys).toContain('<candidate-outgoing-message>');
    expect(guardLlmSys).toContain('"allow": true');
    expect(guardLlmSys).toContain('Send Guard Rules For Spam Moderation');

    const guardDecTail = await renderSendGuardVolatileTail({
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
      animation: { sourceMessageId: '88', pack: 'Cats', packId: 'cat_pack', emoji: '😺' },
    })).toContain('<animation source-message-id="88" pack="Cats" pack-id="cat_pack" emoji="😺"/>');

    expect(() => parseDecisionQuestionsXml('<questions><predicate name="a"><instructions>ok</instructions><yes>y</yes></predicate></questions>'))
      .toThrow(/both <yes> and <no>/);
    expect(() => parseDecisionQuestionsXml('<questions><choice name="a"><instructions>ok</instructions><option value="x">only one</option></choice></questions>'))
      .toThrow(/at least 2/);
  });
});
