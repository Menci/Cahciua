import { describe, expect, it } from 'vitest';

import {
  renderImageToTextSystemPrompt,
  renderPrimaryColdCompactionPrompt,
  renderPrimaryLiveCompactionPrompt,
  renderPrimarySystemPrompt,
  renderProbeSystemPrompt,
  renderStickerPackSummarySystemPrompt,
} from './catalog';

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
});
