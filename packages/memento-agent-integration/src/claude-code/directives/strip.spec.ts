import { describe, expect, it } from 'vitest';

import { DEFAULT_STRIP_RULES, parseStripRules, stripBundles } from './strip.js';

const FOOTER = '─'.repeat(60);

describe('parseStripRules', () => {
  it('reads open only, open=>close, and drops empty entries', () => {
    expect(parseStripRules(' [Tool: | [Image #=>] || =>x | [Mail=>' + FOOTER + ' ')).toEqual([
      { open: '[Tool:', close: null },
      { open: '[Image #', close: ']' },
      { open: '[Mail', close: FOOTER },
    ]);
  });

  it('is empty when the setting is missing or blank', () => {
    expect(parseStripRules(undefined)).toEqual([]);
    expect(parseStripRules('  ')).toEqual([]);
  });
});

describe('stripBundles', () => {
  const rules = parseStripRules(`[Tool: =>${FOOTER}|[Image #=>]|[Note:`);

  it('returns the prompt as is when there are no rules or nothing matches', () => {
    expect(stripBundles('  PR 1 봐줘\n', [])).toEqual({ text: '  PR 1 봐줘\n', stripped: false });
    expect(stripBundles('PR 1 봐줘 [Tool: 글 가운데는 건드리지 않는다', rules).stripped).toBe(false);
  });

  it('removes a multi-line bundle through its closing line and keeps the human text after it', () => {
    const prompt = `[Tool: 안내문 첫 줄\n──── From: bot ────\nSubject: 가짜 보고\n본문 한 줄\n${FOOTER}\n\n배포 순서가 왜 바뀌었는지 알려줘`;
    expect(stripBundles(prompt, rules)).toEqual({ text: '배포 순서가 왜 바뀌었는지 알려줘', stripped: true });
  });

  it('returns an empty text when only the bundle was there', () => {
    expect(stripBundles(`[Tool: 안내\n${FOOTER}\n`, rules)).toEqual({ text: '', stripped: true });
    expect(stripBundles('[Image #3]', rules)).toEqual({ text: '', stripped: true });
  });

  it('removes a placeholder on the same line and keeps the question', () => {
    expect(stripBundles('[Image #2] 이 화면 왜 깨져?', rules)).toEqual({ text: '이 화면 왜 깨져?', stripped: true });
    expect(stripBundles('[Image #1][Image #2]\n이 화면 왜 깨져?', rules).text).toBe('이 화면 왜 깨져?');
  });

  it('removes several bundles in one prompt, before and after the human text', () => {
    const prompt = `[Tool: 앞 안내\n${FOOTER}\n\n사람이 쓴 질문\n\n[Tool: 뒤 안내\n${FOOTER}`;
    expect(stripBundles(prompt, rules).text).toBe('사람이 쓴 질문');
  });

  it('ends a rule without a close at its paragraph', () => {
    expect(stripBundles('[Note: 안내 첫 줄\n안내 둘째 줄\n\n사람 글', rules)).toEqual({ text: '사람 글', stripped: true });
  });

  it('removes only the opening line when the close is not found', () => {
    expect(stripBundles('[Tool: 끝 글이 없는 안내\n사람 글 한 줄\n\n사람 글 둘', rules).text).toBe('사람 글 한 줄\n\n사람 글 둘');
    expect(stripBundles('[Image #1 질문 하나\n다음 줄 질문 ] 끝', rules).text).toBe('다음 줄 질문 ] 끝');
  });

  it('accepts a close only at the end of a later line, within the line window', () => {
    const far = `[Tool: 안내\n${'본문\n'.repeat(400)}${FOOTER}\n사람 글`;
    expect(stripBundles(far, rules).text).toContain('사람 글');
    expect(stripBundles(far, rules).text.split('\n').length).toBeGreaterThan(300);
    expect(stripBundles(`[Tool: 안내\n본문 ${FOOTER} 가운데\n${FOOTER}\n사람 글`, rules).text).toBe('사람 글');
  });

  it('handles CRLF line endings', () => {
    expect(stripBundles('[Note: 안내\r\n\r\n사람 글', rules).text).toBe('사람 글');
    expect(stripBundles(`[Tool: 안내\r\n${FOOTER}\r\n\r\n사람 글`, rules).text).toBe('사람 글');
  });

  it('collapses the blank lines a removed bundle leaves behind', () => {
    expect(stripBundles('질문\n\n[Image #1]\n\n뒤', rules).text).toBe('질문\n\n뒤');
  });

  it('matches only at the start of a line', () => {
    expect(stripBundles('질문입니다 [Image #1] 이거요', rules)).toEqual({ text: '질문입니다 [Image #1] 이거요', stripped: false });
    expect(stripBundles('질문입니다\n  [Image #1] 이거요', rules).text).toBe('질문입니다\n이거요');
  });

  it('pairs a nested bundle of the same rule with its own close', () => {
    const nested = parseStripRules('<<<=>>>>');
    expect(stripBundles('<<<\na\n<<<\nb\n>>>\nc\n>>>\n사람 글', nested).text).toBe('사람 글');
    expect(stripBundles('```\n코드\n```\n사람 글', parseStripRules('```=>```')).text).toBe('사람 글');
  });

  it('stays linear on a large paste of placeholder lines', () => {
    const big = '[Image #1] 질문 줄\n'.repeat(80_000);
    const started = performance.now();
    const result = stripBundles(big, rules);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.text.split('\n')).toHaveLength(80_000);
  });

  it('never loops on odd input', () => {
    expect(stripBundles('', rules)).toEqual({ text: '', stripped: false });
    expect(stripBundles('[Image #', rules).text).toBe('');
    expect(stripBundles('\n\n[Note:', rules).text).toBe('');
  });
});

describe('default rules (#1930)', () => {
  const strip = (text: string) => stripBundles(text, DEFAULT_STRIP_RULES);

  it('drops the image marker Claude Code puts before the human text', () => {
    expect(strip('[Image #1] 로그인 화면이 왜 깨져?')).toEqual({ text: '로그인 화면이 왜 깨져?', stripped: true });
    expect(strip('[Image #1][Image #2] 비교해줘').text).toBe('비교해줘');
    expect(strip('이거 봐줘\n[Image #3]\n왜 깨져?').text).toBe('이거 봐줘\n왜 깨져?');
  });

  it('leaves a marker the user mentions in the middle of a line', () => {
    expect(strip('위 [Image #1] 에서 버튼이 안 보여')).toEqual({ text: '위 [Image #1] 에서 버튼이 안 보여', stripped: false });
  });

  it('leaves a quote that starts with a marker', () => {
    expect(strip('> [Image #1] 이 말이 맞아?\n내 생각은 달라').stripped).toBe(false);
  });

  it('leaves a line whose first ] is not the marker close, like arrays and tags', () => {
    for (const text of ['[Image #1 에서 배열 arr[0] 문제', '[Image #tags] 설명', '[Image #] 설명', '[Image # 1] 설명']) {
      expect(strip(text)).toEqual({ text, stripped: false });
    }
  });

  it('leaves a line that starts like a marker but never closes it, and the lines after it', () => {
    const text = '[Image #1 에 대해 설명해줘\n자세한 건 목록 [1]\n그리고 배포 순서도 알려줘';
    expect(strip(text)).toEqual({ text, stripped: false });
  });

  it('leaves a marker inside a code fence, and drops one after the fence closes', () => {
    const fenced = '```\n[Image #1] sample\n```\n이 코드 왜 이래?';
    expect(strip(fenced)).toEqual({ text: fenced, stripped: false });
    expect(strip('~~~\n[Image #1] x\n~~~\n[Image #2] 질문').text).toBe('~~~\n[Image #1] x\n~~~\n질문');
  });

  it('leaves a marker that has text glued right after it, like a link or a particle', () => {
    for (const text of ['[Image #2](https://example.com/a.png) 이 그림', '[Image #3]의 설명이 틀렸어', '[Image #4]: 캡션']) {
      expect(strip(text)).toEqual({ text, stripped: false });
    }
    expect(strip('[Image #1]\t탭 뒤 질문').text).toBe('탭 뒤 질문');
    expect(strip('[Image #1][Image #2] 비교해줘').text).toBe('비교해줘');
  });

  it('does not treat other tool markers as bundles', () => {
    for (const text of ['[Orca: 안내] 질문', '[Pasted text #1 +3 lines] 질문', '<ide_opened_file>a.ts</ide_opened_file> 질문']) {
      expect(strip(text)).toEqual({ text, stripped: false });
    }
  });

  it('is off for a rule that has no sameLineOnly flag, so a setting can still span lines', () => {
    expect(stripBundles('[Image #1\n계속\n끝]\n질문', parseStripRules('[Image #=>]')).text).toBe('질문');
  });
});
