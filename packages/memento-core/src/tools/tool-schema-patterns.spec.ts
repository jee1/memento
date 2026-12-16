import { describe, expect, it } from 'vitest';

import { getAllTools } from './index.js';

function patternsIn(node: unknown): string[] {
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'pattern' && typeof value === 'string' ? [value] : patternsIn(value),
  );
}

const found = getAllTools().flatMap((tool) =>
  patternsIn(tool.inputSchema).map((pattern) => `${tool.name}: ${pattern}`),
);

// 일부 클라이언트의 스키마 변환기는 이 표기를 읽지 못해 도구 인자 스키마 전체를 버린다
describe('tool input schema patterns', () => {
  it('sees the memory id patterns of every tool that takes one', () => {
    expect(found.filter((entry) => entry.includes('mem_'))).toHaveLength(7);
  });

  it('uses no (? group and no \\w, \\d or \\- escape', () => {
    expect(found.filter((entry) => /\(\?|\\[wd-]/.test(entry))).toEqual([]);
  });
});
