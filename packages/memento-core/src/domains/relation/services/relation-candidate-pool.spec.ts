import { describe, expect, it } from 'vitest';
import type { MemoryItem } from '../../../shared/types/memory.types.js';
import { clipRelationText, compressRelationMemories, RELATION_TEXT_CHARS } from './relation-candidate-pool.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('clipRelationText', () => {
  it('does not split an emoji that straddles the cut', () => {
    const text = `${'가'.repeat(199)}🏠 이후 내용`;
    const clipped = clipRelationText(text, 200);
    expect(LONE_SURROGATE.test(clipped)).toBe(false);
    expect(clipped).toBe(`${'가'.repeat(199)}...`);
  });

  it('keeps an emoji that ends exactly at the cut', () => {
    const text = `${'가'.repeat(198)}🏠 이후 내용`;
    expect(clipRelationText(text, 200)).toBe(`${'가'.repeat(198)}🏠...`);
  });

  it('returns short text unchanged', () => {
    expect(clipRelationText('짧은 🏠', 200)).toBe('짧은 🏠');
  });
});

describe('compressRelationMemories', () => {
  const memory = (id: string, content: string): MemoryItem => ({
    id, type: 'episodic', content, importance: 0.5, privacy_scope: 'private', created_at: new Date('2026-01-01T00:00:00.000Z'), pinned: false,
  });

  it('비밀 값을 표식으로 바꾼 뒤에 자르고 받은 기억은 바꾸지 않는다', () => {
    const value = 'Kx7mQ2vLp9RtW4';
    const head = ' DB_PASSWORD=';
    const source = memory('m1', `${'가'.repeat(RELATION_TEXT_CHARS - head.length - 6)}${head}${value} 뒤`);
    const before = source.content;
    const { pool: [sent] } = compressRelationMemories(memory('new', '새 글'), [source], 500);
    expect(sent!.content).not.toContain(value.slice(0, 4));
    expect(sent!.id).toBe('m1');
    expect(source.content).toBe(before);
  });

  it('비밀 값이 없는 글은 길이만 줄이고 순서를 지킨다', () => {
    const long = '토큰 수를 줄이는 법. '.repeat(30);
    const { sourceText, pool: sent } = compressRelationMemories(memory('new', long), [memory('m1', '비밀번호는 석 달마다 바꾼다  🏠\n'), memory('m2', long)], 500);
    expect(sourceText).toBe(long);
    expect(sent.map((m) => [m.id, m.content])).toEqual([
      ['m1', '비밀번호는 석 달마다 바꾼다  🏠\n'],
      ['m2', clipRelationText(long, RELATION_TEXT_CHARS)],
    ]);
  });
});
