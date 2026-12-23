import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * #1937 spec 5.2: domains/memory/attachment/ 안에서 fs, child_process, module 을 부르는 파일은 허용 목록뿐이다.
 * 경로를 다루는 코드가 가드를 거치지 않고 늘어나는 것을 막는다. scripts/check-path-traversal.ts 가 허용 파일을
 * 위반으로 잡으면 그 파일만 --exclude 로 빼고, 이 시험이 대신 지킨다.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const attachmentDir = path.resolve(here, '..', '..', 'domains', 'memory', 'attachment');

/**
 * 모듈마다 쓸 수 있는 파일. fs 는 경로를 다루는 자리, child_process 는 변환 자식을 띄우는 자리,
 * module(createRequire)은 변환 패키지를 절대 경로로 불러오는 자리뿐이다. fs-extra, graceful-fs 와
 * process.binding 은 어디에서도 쓰지 않는다(가드를 건너뛰는 다른 길이 된다).
 */
const MODULE_ALLOWLIST: Record<string, readonly string[]> = {
  fs: [
    'attachment-path-guard.ts',
    'attachment-temp.ts',
    'attachment-convert-child.ts',
    'attachment-module-resolver.ts',
    'attachment-proc.ts',
    'attachment-owned-dir.ts',
    'attachment-store.ts',
    'attachment-stt-spool.ts',
    'attachment-stt-intake.ts',
    'attachment-command-runner.ts',
    'attachment-describe-intake.ts',
  ],
  child_process: ['attachment-child-process.ts', 'attachment-command-runner.ts'],
  module: ['attachment-convert-child.ts', 'attachment-module-resolver.ts'],
  'fs-extra': [],
  'graceful-fs': [],
  'process.binding': [],
};

/** 'node:fs/promises' 같은 지정자를 허용 목록의 열쇠로. 감시하지 않는 모듈이면 null */
function watchedModule(specifier: string): string | null {
  const name = specifier.replace(/^node:/, '').replace(/^fs\/promises$/, 'fs');
  return name in MODULE_ALLOWLIST ? name : null;
}

function findWatchedUsage(source: string, fileName = 'probe.ts'): Array<{ module: string; how: string }> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Array<{ module: string; how: string }> = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const module = watchedModule(node.moduleSpecifier.text);
      if (module) found.push({ module, how: `import ${node.moduleSpecifier.text}` });
    }
    if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      const module = (isDynamicImport || isRequire) && arg && ts.isStringLiteralLike(arg) ? watchedModule(arg.text) : null;
      if (module) found.push({ module, how: `${isRequire ? 'require' : 'import()'} ${(arg as ts.StringLiteralLike).text}` });
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'process'
      && (node.name.text === 'binding' || node.name.text === 'dlopen')) {
      found.push({ module: 'process.binding', how: `process.${node.name.text}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const findFsUsage = (source: string, fileName?: string): string[] =>
  findWatchedUsage(source, fileName).filter((u) => u.module === 'fs').map((u) => u.how);

/** 하위 폴더까지 훑는다. 시험 폴더(__tests__)와 spec 은 뺀다. */
async function listProductionFiles(dir: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') files.push(...(await listProductionFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`)));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      files.push(`${prefix}${entry.name}`);
    }
  }
  return files;
}

describe('attachment fs boundary (#1937)', () => {
  it('fs, child_process, module 을 쓰는 파일은 모듈마다 허용 목록뿐이다', async () => {
    const files = await listProductionFiles(attachmentDir);
    expect(files).toContain('attachment-path-guard.ts');
    const offenders = [];
    for (const file of files) {
      for (const { module, how } of findWatchedUsage(await readFile(path.join(attachmentDir, file), 'utf8'), file)) {
        if (!MODULE_ALLOWLIST[module]!.includes(file)) offenders.push(`${file}: ${how}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('허용 목록의 파일은 모두 있고 그 모듈을 실제로 쓴다(죽은 항목이 없다)', async () => {
    for (const [module, files] of Object.entries(MODULE_ALLOWLIST)) {
      for (const file of files) {
        const usage = findWatchedUsage(await readFile(path.join(attachmentDir, file), 'utf8'), file);
        expect(usage.some((u) => u.module === module), `${file} ${module}`).toBe(true);
      }
    }
  });

  it('감지기는 정적, 동적, require, re-export 를 모두 잡는다', () => {
    expect(findFsUsage("import { readFile } from 'node:fs/promises';")).toHaveLength(1);
    expect(findFsUsage("import fs from 'fs';")).toHaveLength(1);
    expect(findFsUsage("export { readFileSync } from 'node:fs';")).toHaveLength(1);
    expect(findFsUsage("const m = await import('fs/promises');")).toHaveLength(1);
    expect(findFsUsage("const fs = require('node:fs');")).toHaveLength(1);
    expect(findFsUsage("import path from 'node:path';")).toEqual([]);
    expect(findWatchedUsage("import { spawn } from 'node:child_process';")[0]?.module).toBe('child_process');
    expect(findWatchedUsage("import fse from 'fs-extra';")[0]?.module).toBe('fs-extra');
    expect(findWatchedUsage("const b = process.binding('fs');")[0]?.module).toBe('process.binding');
  });

  it('기능이 꺼진 설치가 불러오는 첨부 모듈은 fs 없는 열둘(오류 문구, 금지 글자, 기동 진입, 본문, 자동으로 붙는 본문, 받아쓰기와 그림 설명의 작업 행과 기동, 작업 중인 기억 고르기, 복사본의 행과 기동)뿐이다(나머지는 지연 불러오기)', async () => {
    const srcRoot = path.resolve(attachmentDir, '..', '..', '..');
    // 정적으로 불러도 되는 것은 fs 와 자식 프로세스를 쓰지 않는 순수 모듈뿐이다(쓰기 트랜잭션 안의 합치기가 이벤트 루프를 넘기지 않게 본문 모듈도 여기)
    const STATIC_OK = new Set([
      'attachment-errors.js',
      'attachment-path-chars.js',
      'attachment-boot.js',
      'attachment-body.js',
      'attachment-auto-text.js',
      'attachment-transcription-job.js',
      'attachment-transcription-boot.js',
      'attachment-transcription-scope.js',
      'attachment-description-job.js',
      'attachment-description-boot.js',
      'attachment-store-boot.js',
      'attachment-store-rows.js',
    ]);
    // 첨부가 든 호출에서만 동적으로 불러오는 진입. 이 파일 안의 정적 import 는 괜찮고, 이 파일을 정적으로 부르면 안 된다
    const LAZY_ENTRY = 'domains/memory/remember/remember-tool-attachments.ts';
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && full !== attachmentDir) await walk(full);
          continue;
        }
        if (!entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts') || path.relative(srcRoot, full) === LAZY_ENTRY) continue;
        const sf = ts.createSourceFile(entry.name, await readFile(full, 'utf8'), ts.ScriptTarget.Latest, true);
        for (const stmt of sf.statements) {
          if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue;
          const spec = stmt.moduleSpecifier;
          if (!spec || !ts.isStringLiteral(spec) || !/(attachment\/attachment-[a-z-]+|remember-tool-attachments)\.js$/.test(spec.text)) continue;
          const typeOnly = ts.isImportDeclaration(stmt) ? !!stmt.importClause?.isTypeOnly : stmt.isTypeOnly;
          if (!typeOnly && !STATIC_OK.has(path.basename(spec.text))) offenders.push(`${path.relative(srcRoot, full)}: ${spec.text}`);
        }
      }
    };
    await walk(srcRoot);
    expect(offenders).toEqual([]);
    const boot = await readFile(path.join(attachmentDir, 'attachment-boot.ts'), 'utf8');
    expect(boot).not.toMatch(/^import .*attachment-(path-guard|temp)\.js/m);
    const sttBoot = await readFile(path.join(attachmentDir, 'attachment-transcription-boot.ts'), 'utf8');
    expect(sttBoot).not.toMatch(/^import (?!type ).*attachment-(transcription-cleanup|transcription-worker|proc|stt-spool)\.js/m);
    const describeBoot = await readFile(path.join(attachmentDir, 'attachment-description-boot.ts'), 'utf8');
    expect(describeBoot).not.toMatch(/^import (?!type )(?!.*(?:config|logger|remember)).*\.js/m);
    const storeBoot = await readFile(path.join(attachmentDir, 'attachment-store-boot.ts'), 'utf8');
    expect(storeBoot).not.toMatch(/^import (?!type )(?!.*logger).*\.js/m);
    for (const file of [
      'attachment-errors.ts',
      'attachment-path-chars.ts',
      'attachment-body.ts',
      'attachment-auto-text.ts',
      'attachment-transcription-job.ts',
      'attachment-transcription-boot.ts',
      'attachment-description-job.ts',
      'attachment-description-boot.ts',
      'attachment-store-boot.ts',
      'attachment-store-rows.ts',
    ]) {
      expect(findWatchedUsage(await readFile(path.join(attachmentDir, file), 'utf8'), file), file).toEqual([]);
    }
  });
});
