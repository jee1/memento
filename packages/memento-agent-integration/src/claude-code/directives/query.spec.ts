import { describe, expect, it } from 'vitest';

import { planCaseSearch } from './query.js';
import { parseStripRules } from './strip.js';

const searchQuery = (prompt: string): string => {
  const plan = planCaseSearch(prompt);
  if (plan.kind !== 'search') throw new Error(`expected search, got skip:${plan.reason}`);
  return plan.query;
};

const skipReason = (prompt: string): string => {
  const plan = planCaseSearch(prompt);
  if (plan.kind !== 'skip') throw new Error(`expected skip, got query:${plan.query}`);
  return plan.reason;
};

describe('planCaseSearch', () => {
  it('skips background task notifications', () => {
    expect(skipReason('<task-notification>build finished</task-notification>')).toBe('task-notification');
  });

  it.each(['진행해줘', '네 좋아 계속 진행해', 'ok', 'yes please continue', '이어서 마무리해줘', '확인했어 맞아'])(
    'skips an utterance without a topic: %s',
    (prompt) => {
      expect(skipReason(prompt)).toBe('no-topic');
    },
  );

  it('skips a link-only prompt and a pasted log without prose', () => {
    expect(skipReason('https://example.com/blog/some-article?id=1')).toBe('no-topic');
    expect(
      skipReason('2026-12-01T10:00:00Z INFO start\n2026-12-01T10:00:01Z ERROR failed\n    at run (/a/b.js:1:1)'),
    ).toBe('no-topic');
    expect(skipReason('```\nnpm ERR! code E404\nnpm ERR! 404 Not Found\n```')).toBe('no-topic');
  });

  it('searches with the first 500 code points of the prompt as written', () => {
    const prompt = `PR 1844 리뷰해줘 ${'가'.repeat(600)}`;
    expect([...searchQuery(prompt)]).toHaveLength(500);
    expect(searchQuery(prompt)).toBe([...prompt].slice(0, 500).join(''));
  });

  it('accepts a single strong term even when the sentence is short', () => {
    expect(searchQuery('#1919 봐줘')).toBe('#1919 봐줘');
    expect(searchQuery('README.md 확인')).toBe('README.md 확인');
  });

  it('accepts a two-word topic without any strong term', () => {
    expect(searchQuery('은행 등록 어떻게 해야해?')).toBe('은행 등록 어떻게 해야해?');
  });

  it('does not count opaque ids as a topic', () => {
    expect(skipReason('term_0c8397ca-ce3c-4e23-9ea0-ffe292fce199')).toBe('no-topic');
  });

  it('keeps a line that merely starts with a bracket', () => {
    expect(planCaseSearch('[브리핑] PR 1863 재리뷰 요청').kind).toBe('search');
  });

  it('reads only the first 500 code points', () => {
    const tail = `${'네 '.repeat(300)}#9999`;
    expect(skipReason(tail)).toBe('no-topic');
  });

  it.each([
    'Debug why PR 1844 fails to load',
    'Error handling in engine.ts looks wrong',
    'Info 1919 봐줘',
    '> 인용문\n이거 어떻게 생각해?',
    '[1] 이 기능을 설명해줘 자세히',
    '그래프 봐줘',
    '이어폰 연결 확인서 작성',
    '/home/jee1lee/git/memento/packages/agent/src/claude/directives/query/thing/another/dir/query.ts 봐줘',
  ])('keeps a prompt with a topic: %s', (prompt) => {
    expect(planCaseSearch(prompt).kind).toBe('search');
  });

  it.each(['12/03 까지 진행해줘', '안녕하세요 감사합니다'])(
    'does not count loose patterns as a topic: %s',
    (prompt) => {
      expect(skipReason(prompt)).toBe('no-topic');
    },
  );

  it('treats one topic word plus a filler verb as no topic', () => {
    expect(skipReason('배포 진행해줘')).toBe('no-topic');
  });

  it('skips a log-level line but keeps the prose around it', () => {
    expect(skipReason('[ERROR] connection refused\nERROR: boom')).toBe('no-topic');
    expect(planCaseSearch('[ERROR] connection refused\n#1919 원인 봐줘').kind).toBe('search');
  });

  it('skips by a configured prefix even when the prompt has a topic, after trimming leading space', () => {
    expect(planCaseSearch('  [Tool notice: #1844 gate', ['[Tool notice:'])).toEqual({ kind: 'skip', reason: 'skip-prefix' });
    expect(planCaseSearch('#1844 gate [Tool notice:', ['[Tool notice:']).kind).toBe('search');
    expect(planCaseSearch('#1844 gate').kind).toBe('search');
  });

  it.each([
    'pre-commit hook',
    'on-call 일정',
    'why is it slow',
    'how to deploy',
    'v2.3.15 릴리스',
    'PR 올려줘',
    'CI 통과',
    '```\nfoo bar baz\n\n무엇이 문제야 알려줘?',
  ])('keeps a short prompt with one topic: %s', (prompt) => {
    expect(planCaseSearch(prompt).kind).toBe('search');
  });

  it.each(['2026/12/03 까지 진행해줘', 'OK 진행해줘', '배포했어?', '로그 확인'])('skips: %s', (prompt) => {
    expect(planCaseSearch(prompt).kind).toBe('skip');
  });

  describe('scripts without a filler list', () => {
    const FOREIGN = [
      'デプロイの手順を教えてください',
      '请帮我检查这个部署问题',
      'Как настроить деплой сервера',
      'Comment déployer le serveur en production',
      'ช่วยตรวจสอบการติดตั้งเซิร์ฟเวอร์ให้หน่อย',
      'مرحبا كيف أقوم بنشر الخادم',
    ];

    it.each(FOREIGN)('keeps searching a prompt the 10-character rule searched: %s', (prompt) => {
      expect(planCaseSearch(prompt).kind).toBe('search');
    });

    it('never skips a non-Korean, non-English prompt of 10 or more characters that the old rule searched', () => {
      const oldRuleSearches = (p: string): boolean => [...p.trim()].length >= 10;
      for (const prompt of [...FOREIGN, '日本語だけの短い文です。', '好的，我明白了，谢谢你的帮助', 'Спасибо большое!!!']) {
        if (oldRuleSearches(prompt)) expect(planCaseSearch(prompt).kind, prompt).toBe('search');
      }
    });

    it('still skips what the old rule skipped when it is short', () => {
      for (const prompt of ['ありがとう', '谢谢', 'Спасибо']) expect(planCaseSearch(prompt).kind, prompt).toBe('skip');
    });

    it('counts two words of another script as a topic', () => {
      expect(planCaseSearch('Привет мир').kind).toBe('search');
    });
  });

  describe('with bundle strip rules', () => {
    const FOOTER = '─'.repeat(60);
    const rules = parseStripRules(`[Tool: =>${FOOTER}|[Image #=>]`);
    const plan = (prompt: string, skip: readonly string[] = []) => planCaseSearch(prompt, skip, rules);
    const bundle = `[Tool: 이 알림은 자동으로 붙은 안내입니다\n──── From: bot ────\nSubject: 가짜 보고 (항목 7)\n본문 줄\n${FOOTER}`;

    it('skips a prompt that is only a bundle', () => {
      expect(plan(bundle)).toEqual({ kind: 'skip', reason: 'bundle-only' });
      expect(plan('[Image #4]')).toEqual({ kind: 'skip', reason: 'bundle-only' });
    });

    it('searches with the human text left after a bundle, not with the bundle', () => {
      expect(plan(`${bundle}\n\n배포 순서가 왜 바뀌었는지 알려줘`)).toEqual({
        kind: 'search',
        query: '배포 순서가 왜 바뀌었는지 알려줘',
        stripped: true,
      });
    });

    it('searches with the question after an image placeholder', () => {
      expect(plan('[Image #1] 로그인 화면이 왜 깨져?')).toEqual({ kind: 'search', query: '로그인 화면이 왜 깨져?', stripped: true });
    });

    it('applies the no-topic rule to what is left', () => {
      expect(plan(`${bundle}\n\n진행해줘`)).toEqual({ kind: 'skip', reason: 'no-topic' });
      expect(plan('[Image #1] 계속')).toEqual({ kind: 'skip', reason: 'no-topic' });
    });

    it.each([
      ['일본어', '[Image #1] 設定ファイルの場所を教えて'],
      ['러시아어', '[Image #1] Почему падает сборка проекта'],
      ['악센트 라틴', '[Image #1] ¿Cómo configuro la autenticación?'],
      ['한자', '[Image #1] 資料庫連線失敗 原因是什麼'],
    ])('keeps a topic written in %s', (_name, prompt) => {
      expect(plan(prompt).kind).toBe('search');
    });

    it('lets a skip prefix win over the strip rules', () => {
      expect(plan(`${bundle}\n\n질문이 있습니다 배포 순서`, ['[Tool:'])).toEqual({ kind: 'skip', reason: 'skip-prefix' });
    });

    it('still recognises a notification or a skip prefix that follows a bundle', () => {
      expect(plan('[Image #1]\n<task-notification>build done</task-notification>')).toEqual({ kind: 'skip', reason: 'task-notification' });
      expect(plan('[Image #1]\n[Tool notice: #1844 gate review', ['[Tool notice:'])).toEqual({ kind: 'skip', reason: 'skip-prefix' });
    });

    it('keeps the default behaviour without rules', () => {
      const prompt = `${bundle}\n\n배포 순서가 왜 바뀌었는지 알려줘`;
      expect(planCaseSearch(prompt)).toEqual({ kind: 'search', query: [...prompt].slice(0, 500).join(''), stripped: false });
    });
  });
});
