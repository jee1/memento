/**
 * 되풀이 실수 검사가 함께 쓰는 파일 훑기와 구문 도우미.
 * 타입 체커를 쓰지 않으므로 의존성을 설치하지 않은 옛 커밋 트리도 읽는다.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { listRepoFiles } from './repo-files.js';

export interface RuleFinding<Rule extends string = string> {
  rule: Rule;
  file: string;
  line: number;
  snippet: string;
}

const SKIP_DIR = new Set(['node_modules', 'dist', '.git', 'coverage', 'graphify-out', 'test-results']);
const TEST_DIR = new Set(['__tests__', 'test', 'tests']);
const SOURCE_FILE = /\.(?:ts|js|mjs|cjs)$/;
const TEST_FILE = /\.(?:spec|test)\.[cm]?[jt]s$/;

/**
 * root 아래 모든 파일의 상대 경로('/' 구분). 산출물과 설치 폴더는 뺀다.
 * root 가 git 작업 트리의 맨 위면 gitignore 대상도 빼고, 풀어 놓은 옛 커밋이면 폴더를 그대로 훑는다.
 */
export function listTreeFiles(root: string): string[] {
  if (existsSync(join(root, '.git'))) {
    return listRepoFiles(root).map((file: { relPath: string }) => file.relPath)
      .filter((path: string) => !path.split('/').some((part) => SKIP_DIR.has(part))).sort();
  }
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIR.has(name)) continue;
      const full = join(dir, name);
      const stat = statSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) walk(full);
      else out.push(relative(root, full).split(sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

export function isSourceFile(path: string): boolean {
  return SOURCE_FILE.test(path) && !path.endsWith('.d.ts');
}

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path) || path.split('/').some((part) => TEST_DIR.has(part));
}

export function readTreeFile(root: string, path: string): string {
  return readFileSync(join(root, path), 'utf-8');
}

export function parseSource(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

/** pos 가 놓인 줄(1부터)과 그 줄의 글. */
export function lineAt(source: ts.SourceFile, pos: number): { line: number; snippet: string } {
  const { line } = source.getLineAndCharacterOfPosition(pos);
  const start = source.getPositionOfLineAndCharacter(line, 0);
  const end = source.text.indexOf('\n', start);
  return { line: line + 1, snippet: source.text.slice(start, end < 0 ? undefined : end).trim() };
}

/** 결과를 표준 출력에 쓰고 종료 코드를 돌려준다. 읽은 파일이 0개면 실패다. */
export function reportFindings(
  title: string,
  scanned: number,
  findings: RuleFinding[],
  options: { json: boolean; ci: boolean },
): number {
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ scanned, findings })}\n`);
  } else {
    for (const f of findings) process.stdout.write(`${f.file}:${f.line} [${f.rule}] ${f.snippet}\n`);
    process.stdout.write(`${title}: 파일 ${scanned}개, 지적 ${findings.length}건\n`);
  }
  if (scanned === 0) {
    process.stderr.write(`${title}: 읽은 파일이 0개입니다. --root 를 확인하십시오.\n`);
    return 1;
  }
  return options.ci && findings.length > 0 ? 1 : 0;
}
