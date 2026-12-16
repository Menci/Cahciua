import { describe, expect, it } from 'vitest';

import { parseConfig } from './config';

const baseConfig = () => ({
  models: {
    primary: {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'gpt-main',
      apiFormat: 'responses',
    },
    dec: {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'gpt-6-luna-decisions',
      apiFormat: 'decisions',
      enablePromptCacheKey: true,
    },
    sysone: {
      apiBaseUrl: 'https://example.test/v1',
      apiKey: 'k',
      model: 'microsoft-decision-1-1',
      apiFormat: 'systemone',
      enableLongContext: true,
    },
  },
  telegram: { botToken: 't', apiId: 1, apiHash: 'h' },
  runtime: { writeFile: ['cat'], readFile: ['cat'] },
  chats: {
    '-1001': {
      probe: { model: 'dec' },
      sendGuard: { model: 'sysone', maxRejectionsPerTurn: 2 },
    },
  },
});

describe('decisions / systemone and sendGuard config validation', () => {
  it('parses decisions and systemone endpoints for probe and sendGuard with defaults', () => {
    const cfg = parseConfig(baseConfig());
    const chat = cfg.chats.get('-1001')!;
    expect(chat.probe.model).toMatchObject({
      apiFormat: 'decisions',
      model: 'gpt-6-luna-decisions',
      enablePromptCacheKey: true,
    });
    expect(chat.sendGuard).toMatchObject({
      maxRejectionsPerTurn: 2,
      model: {
        apiFormat: 'systemone',
        model: 'microsoft-decision-1-1',
        enableLongContext: true,
      },
    });

    const withDefaultCap = baseConfig();
    withDefaultCap.chats['-1001'].sendGuard = { model: 'dec' } as never;
    const cfg2 = parseConfig(withDefaultCap);
    expect(cfg2.chats.get('-1001')!.sendGuard?.maxRejectionsPerTurn).toBe(1);
  });

  it('rejects decision-only endpoints on generative roles and enforces imageToText when sendGuard caps images', () => {
    const badPrimary = baseConfig();
    (badPrimary.chats['-1001'] as Record<string, unknown>).primary = { model: 'dec' };
    expect(() => parseConfig(badPrimary)).toThrow(/only supports decision roles/);

    const badImg = baseConfig();
    (badImg.chats['-1001'] as Record<string, unknown>).imageToText = { model: 'sysone' };
    expect(() => parseConfig(badImg)).toThrow(/only supports decision roles/);

    const badSummary = { ...baseConfig(), stickerPacks: { summaryModel: 'dec' } };
    expect(() => parseConfig(badSummary)).toThrow(/only supports decision roles/);

    const cappedGuard = baseConfig();
    (cappedGuard.models.sysone as Record<string, unknown>).images = { maxCount: 4, format: 'jpeg', quality: 85 };
    expect(() => parseConfig(cappedGuard)).toThrow(/imageToText must be configured.*sendGuard/);

    const badWebpDec = baseConfig();
    (badWebpDec.models.dec as Record<string, unknown>).images = { format: 'webp', quality: 80 };
    expect(() => parseConfig(badWebpDec)).toThrow();

    const badWebpSysOne = baseConfig();
    (badWebpSysOne.models.sysone as Record<string, unknown>).images = { format: 'webp' };
    expect(() => parseConfig(badWebpSysOne)).toThrow();
  });
});
