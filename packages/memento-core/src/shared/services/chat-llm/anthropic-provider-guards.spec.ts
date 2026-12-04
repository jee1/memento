import { afterEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig, readSupersedeDailyBudgetAtBoot, resolveSupersedeDailyBudgetUsd, resolveSupersedeMaxPairs } from '../../config/index.js';
import { determinePreferredProvider } from '../llm-client-initializer/provider-resolution.js';
import { SummarizationService } from '../../../domains/consolidation/services/summarization-service.js';
import { SETTING_REGISTRY, normalizeSettingValue } from '../../../domains/settings/settings-registry.js';

/** #1840: anthropic 은 기존 채팅 경로(초기화기, 요약)가 다른 제공자로 받아 가지 않는다. */
describe('anthropic 경계 (#1840)', () => {
  const savedPairs = process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS;
  afterEach(() => {
    if (savedPairs === undefined) delete process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS;
    else process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS = savedPairs;
  });

  it('초기화기는 anthropic 일 때 OpenAI, Gemini 클라이언트가 있어도 고르지 않는다', () => {
    const clients = {
      preferredProvider: null,
      openaiClient: {} as never,
      geminiClient: {} as never,
      initializedProviders: ['openai', 'gemini'],
      warnings: [],
    };
    expect(determinePreferredProvider(clients, 'anthropic')).toBeNull();
    expect(determinePreferredProvider(clients, 'auto')).toBe('openai');
  });

  it('요약은 anthropic 을 미설정으로 본다(실패로 세지 않는다)', () => {
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY ?? 'test-gemini';
    const summarizer = new SummarizationService({ ...mementoConfig, llmProvider: 'anthropic', llmProviderOverrides: {} });
    expect(summarizer.hasLlmConfigured()).toBe(false);
  });

  it('쌍 상한은 1~200 정수 글자만 받는다', () => {
    const read = (value: string) => {
      process.env.SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS = value;
      return resolveSupersedeMaxPairs();
    };
    expect(['1.9', '20abc', '0', '201', ' 7 ', '200'].map(read)).toEqual([20, 20, 20, 20, 7, 200]);

    const definition = SETTING_REGISTRY.get('SUPERSEDE_CANDIDATE_SCAN_MAX_PAIRS')!;
    expect(normalizeSettingValue(definition, '1.9')).toHaveProperty('message');
    expect(normalizeSettingValue(definition, '20')).toEqual({ value: '20' });
  });

  it('하루 비용 상한은 0~100 숫자 글자만 받고 아니면 설정하지 않은 것(null)이다 (#1957)', () => {
    const saved = process.env.SUPERSEDE_DAILY_BUDGET_USD;
    const read = (value: string) => {
      process.env.SUPERSEDE_DAILY_BUDGET_USD = value;
      return resolveSupersedeDailyBudgetUsd();
    };
    try {
      expect(['0', '0.5', ' 1.25 ', '100', '100.0', '101', '100.5', '100.0001', '-1', '1e2', 'abc', '0.12345', ''].map(read)).toEqual([0, 0.5, 1.25, 100, 100, null, null, null, null, null, null, null, null]);
    } finally {
      if (saved === undefined) delete process.env.SUPERSEDE_DAILY_BUDGET_USD;
      else process.env.SUPERSEDE_DAILY_BUDGET_USD = saved;
    }
    const definition = SETTING_REGISTRY.get('SUPERSEDE_DAILY_BUDGET_USD')!;
    expect(normalizeSettingValue(definition, '-1')).toHaveProperty('message');
    expect(normalizeSettingValue(definition, '100.5')).toHaveProperty('message');
    expect(normalizeSettingValue(definition, '100')).toEqual({ value: '100' });
    expect(normalizeSettingValue(definition, '0.25')).toEqual({ value: '0.25' });
    expect(normalizeSettingValue(definition, '')).toEqual({ value: '' });
  });

  it('기동 때 읽을 때 값이 있는데 모양이 틀리면(범위 밖 포함) 설정하지 않은 것으로 보고 경고 한 줄을 남긴다 (#1957)', () => {
    const saved = process.env.SUPERSEDE_DAILY_BUDGET_USD;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      process.env.SUPERSEDE_DAILY_BUDGET_USD = '1000';
      expect(readSupersedeDailyBudgetAtBoot()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      process.env.SUPERSEDE_DAILY_BUDGET_USD = '0.5';
      expect(readSupersedeDailyBudgetAtBoot()).toBe(0.5);
      process.env.SUPERSEDE_DAILY_BUDGET_USD = '';
      expect(readSupersedeDailyBudgetAtBoot()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      if (saved === undefined) delete process.env.SUPERSEDE_DAILY_BUDGET_USD;
      else process.env.SUPERSEDE_DAILY_BUDGET_USD = saved;
    }
  });
});
