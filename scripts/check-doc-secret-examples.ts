#!/usr/bin/env node
/**
 * 문서의 예시 secret 검사
 *
 * 문서에 32자 이상 고정 문자열이 API token secret 예시로 있으면 그대로 복사한 설치를 서버가 받는다.
 * 예시는 생성 명령(`openssl rand -hex 32`)이나 32자 미만 자리표시로 쓴다.
 *
 * 대상: docs/, README*, INSTALL*, env.example, compose*.yml, docker-compose*.yml
 * 보는 형태: JSON `"secret"` 값, 그리고 `MEMENTO_API_KEY`, `MEMENTO_TOKEN_SECRET`, `ADMIN_API_KEY` 에 `=` 나 `:` 로 준 값.
 * `${VAR:-기본값}`, `${VAR-기본값}` 은 기본값을 본다. `$VAR`, `$(`, `${` 가 든 값은 고정이 아니다.
 * Authorization 헤더 같은 다른 형태는 보지 않는다.
 *
 * 사용법: npx tsx scripts/check-doc-secret-examples.ts --ci
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/cli.js';
import { listRepoFiles } from './lib/repo-files.js';

/** packages/memento-core `MIN_API_TOKEN_SECRET_LENGTH` 와 같은 값. */
const MIN_ACCEPTED_LENGTH = 32;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SCANNED_PATH =
  /^docs\/.*\.(?:md|json|ya?ml|sh|html|example)$|(?:^|\/)(?:(?:README|INSTALL)[^/]*\.md|env\.example|(?:docker-)?compose[^/]*\.ya?ml)$/;

const KEYS = 'MEMENTO_API_KEY|MEMENTO_TOKEN_SECRET|ADMIN_API_KEY';

const PATTERNS = [
  // JSON 의 "secret": "값". 문자열 안에 이스케이프된 \"secret\" 도 본다.
  /\\*"(?<key>secret)\\*"\s*:\s*\\*"(?<bare>[^"\\\n]*)/g,
  // KEY=값, KEY: 값. 따옴표로 감싼 값은 공백까지 통째로 읽는다.
  new RegExp(
    String.raw`\b(?<key>${KEYS})(?:\\*["'])?[ \t]*(?:=|:(?!-))[ \t]*(?:\\*(?<q>["'])(?<quoted>.*?)\\*\k<q>|(?<bare>\$\{[^}]*\}|\$\(|[^\s"'\x60\\,;(){}[\]]+))`,
    'g',
  ),
  // 다른 줄머리 없이 쓴 ${KEY:-기본값}, ${KEY-기본값}
  new RegExp(String.raw`\$\{(?<key>${KEYS}):?-(?<bare>[^}]*)\}`, 'g'),
];

/** `${VAR:-값}` 은 값을, 고정 문자열이 아니면 빈 문자열을 돌려준다. */
function fixedValue(raw: string): string {
  const fallback = /^\$\{\w+:?-(.*)\}$/.exec(raw);
  if (fallback) return fixedValue(fallback[1] ?? '');
  return raw.startsWith('$') || raw.includes('$(') || raw.includes('${') ? '' : raw;
}

export interface SecretExample {
  line: number;
  key: string;
  length: number;
}

export function isScannedDoc(relPath: string): boolean {
  return SCANNED_PATH.test(relPath);
}

export function findLongSecretExamples(text: string): SecretExample[] {
  const found: SecretExample[] = [];
  text.split('\n').forEach((content, index) => {
    // 두 패턴이 같은 기본값을 함께 잡으므로 줄마다 키 하나당 한 번만 센다.
    const hits = new Map<string, number>();
    for (const pattern of PATTERNS) {
      for (const match of content.matchAll(pattern)) {
        const value = fixedValue(match.groups?.['quoted'] ?? match.groups?.['bare'] ?? '');
        if (value.length >= MIN_ACCEPTED_LENGTH) hits.set(match.groups?.['key'] ?? '', value.length);
      }
    }
    for (const [key, length] of hits) found.push({ line: index + 1, key, length });
  });
  return found;
}

function main(): number {
  const files = listRepoFiles(REPO_ROOT).filter((file) => isScannedDoc(file.relPath));
  const problems = files.flatMap((file) =>
    findLongSecretExamples(readFileSync(file.full, 'utf8')).map((hit) => ({ file: file.relPath, ...hit })),
  );
  console.log(`문서 예시 secret 검사 - 대상 ${files.length}개 파일`);
  if (files.length === 0) {
    console.error('검사할 파일이 없다');
    return 1;
  }
  // 값은 출력하지 않는다. 진짜 secret 이 잘못 들어온 경우에도 CI 로그에 남지 않게 한다.
  for (const p of problems) {
    console.error(`  ${p.file}:${p.line} ${p.key} 뒤에 고정 값 ${p.length}자`);
  }
  if (problems.length > 0) {
    console.error(
      `\n위반 ${problems.length}건: 예시는 \`openssl rand -hex 32\` 생성 명령이나 ${MIN_ACCEPTED_LENGTH}자 미만 자리표시로 바꾼다.`,
    );
    return 1;
  }
  console.log('위반 0건');
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
