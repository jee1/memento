import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSourceFile, isTestFile, listTreeFiles, reportFindings } from './source-scan.js';

describe('source-scan', () => {
  afterEach(() => vi.restoreAllMocks());

  it('설치 폴더와 산출물을 빼고 상대 경로로 훑는다', () => {
    const root = mkdtempSync(join(tmpdir(), 'memento-source-scan-'));
    try {
      for (const dir of ['src', 'node_modules', 'dist']) {
        mkdirSync(join(root, dir));
        writeFileSync(join(root, dir, 'a.ts'), '');
      }
      expect(listTreeFiles(root)).toEqual(['src/a.ts']);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('시험 파일과 선언 파일을 가린다', () => {
    expect([isTestFile('src/a.spec.ts'), isTestFile('src/test/a.ts'), isTestFile('src/latest.ts')]).toEqual([true, true, false]);
    expect([isSourceFile('a.mjs'), isSourceFile('a.d.ts'), isSourceFile('a.json')]).toEqual([true, false, false]);
  });

  it('읽은 파일이 0개면 --ci 없이도 실패한다', () => {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const finding = { rule: 'r', file: 'a.ts', line: 1, snippet: '' };
    expect(reportFindings('검사', 0, [], { json: false, ci: false })).toBe(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(reportFindings('검사', 1, [finding], { json: false, ci: false })).toBe(0);
    expect(reportFindings('검사', 1, [finding], { json: true, ci: true })).toBe(1);
  });
});
