import { describe, expect, it } from 'vitest';

import { parseStripRules, stripBundles } from './strip.js';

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
