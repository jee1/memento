import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * #1937 spec 5.2: domains/memory/attachment/ 안에서 fs 를 부르는 파일은 허용 목록뿐이다.
 * 경로를 다루는 코드가 가드를 거치지 않고 늘어나는 것을 막는다. scripts/check-path-traversal.ts 가 허용 파일을
 * 위반으로 잡으면 그 파일만 --exclude 로 빼고, 이 시험이 대신 지킨다.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const attachmentDir = path.resolve(here, '..', '..', 'domains', 'memory', 'attachment');

const FS_ALLOWED_FILES = [
  'attachment-path-guard.ts',
  'attachment-temp.ts',
  'attachment-convert-child.ts',
  'attachment-module-resolver.ts',
] as const;

const FS_MODULES = new Set(['fs', 'fs/promises', 'node:fs', 'node:fs/promises']);
const FS_MODULE_PATTERN = /^(?:node:)?fs(?:\/promises)?$/;

function findFsUsage(source: string, fileName = 'probe.ts'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (FS_MODULES.has(node.moduleSpecifier.text)) found.push(`import ${node.moduleSpecifier.text}`);
    }
    if (ts.isCallExpression(node)) {
      const [arg] = node.arguments;
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if ((isDynamicImport || isRequire) && arg && ts.isStringLiteralLike(arg) && FS_MODULE_PATTERN.test(arg.text)) {
        found.push(`${isRequire ? 'require' : 'import()'} ${arg.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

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
  it('fs 를 쓰는 파일은 허용 목록뿐이다', async () => {
    const files = await listProductionFiles(attachmentDir);
    expect(files).toContain('attachment-path-guard.ts');
    const offenders = [];
    for (const file of files) {
      if ((FS_ALLOWED_FILES as readonly string[]).includes(file)) continue;
      const usage = findFsUsage(await readFile(path.join(attachmentDir, file), 'utf8'), file);
      if (usage.length > 0) offenders.push(`${file}: ${usage.join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('허용 파일은 가드와 임시 파일 모듈이 실제로 fs 를 쓴다(허용 목록이 죽은 항목을 품지 않는다)', async () => {
    for (const file of ['attachment-path-guard.ts', 'attachment-temp.ts']) {
      expect(findFsUsage(await readFile(path.join(attachmentDir, file), 'utf8'), file).length).toBeGreaterThan(0);
    }
  });

  it('감지기는 정적, 동적, require, re-export 를 모두 잡는다', () => {
    expect(findFsUsage("import { readFile } from 'node:fs/promises';")).toHaveLength(1);
    expect(findFsUsage("import fs from 'fs';")).toHaveLength(1);
    expect(findFsUsage("export { readFileSync } from 'node:fs';")).toHaveLength(1);
    expect(findFsUsage("const m = await import('fs/promises');")).toHaveLength(1);
    expect(findFsUsage("const fs = require('node:fs');")).toHaveLength(1);
    expect(findFsUsage("import path from 'node:path';")).toEqual([]);
  });
});
