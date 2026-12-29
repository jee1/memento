#!/usr/bin/env node
/**
 * 저장소 안의 글이 가리키는 파일이 그것이 도는 자리에 있는지 본다.
 *
 * - import-missing: 상대 경로 import 나 없는 workspace 패키지 이름
 * - package-script-missing: package.json scripts 가 부르는 파일
 * - workflow-path-missing: GitHub workflow 의 paths 필터와 실행 파일
 * - docker-copy-missing: Dockerfile COPY 의 원본(빌드 산출물은 소스 폴더로 바꿔 본다)
 * - npm-file-not-shipped: npm `files` 로 나가는 스크립트가 안 나가는 저장소 파일을 가리킴
 * - image-file-not-shipped: DB 를 여는 npm 명령이 마지막 이미지에 없는 파일을 가리킴
 *
 * dist 는 빌드 산출물이라 같은 자리의 src 파일이 있으면 있다고 본다.
 *
 * 사용법: npx tsx scripts/check-missing-targets.ts [--root=<폴더>] [--format=text|json] [--ci]
 */
import { matchesGlob, posix } from 'node:path';
import ts from 'typescript';
import { isMain, parseArgs } from './lib/cli.js';
import {
  isSourceFile, isTestFile, lineAt, listTreeFiles, parseSource, readTreeFile, reportFindings,
  type RuleFinding,
} from './lib/source-scan.js';

export type MissingTargetRule =
  | 'import-missing'
  | 'package-script-missing'
  | 'workflow-path-missing'
  | 'docker-copy-missing'
  | 'npm-file-not-shipped'
  | 'image-file-not-shipped';
export type MissingTargetFinding = RuleFinding<MissingTargetRule>;

export interface Tree {
  paths: readonly string[];
  read: (path: string) => string;
}

interface Context extends Tree {
  has: (path: string) => boolean;
  isFile: (path: string) => boolean;
  /** 파일, 폴더, dist 산출물까지 쳐서 있는가 */
  provides: (path: string) => boolean;
  report: (rule: MissingTargetRule, file: string, line: number, snippet: string) => void;
}

interface ImportRef {
  specifier: string;
  /** `import type` 이나 `export type` 이라 실행할 때는 지워지는가 */
  typeOnly: boolean;
  line: number;
  snippet: string;
}

const RUNNER = /(?:^|[\s;&|"'(])(?:node|tsx|bash|sh|python3)\s+((?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)+\.(?:ts|js|mjs|cjs|sh|py))\b/g;
const REPO_PATH = /\b((?:packages|apps|scripts|static|config|src)\/[\w@./-]+\.(?:ts|js|mjs|cjs|sh|json))\b/g;
const OPENS_DB = /\b(?:resolveDbPath|openDb|DB_PATH|better-sqlite3)\b/;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '.json', '.d.ts', '/index.ts', '/index.js'];

const trimDot = (path: string): string => posix.normalize(path).replace(/^\.\//, '').replace(/\/$/, '');

function lineOf(text: string, index: number): { line: number; snippet: string } {
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const end = text.indexOf('\n', index);
  return { line: text.slice(0, index).split('\n').length, snippet: text.slice(start, end < 0 ? undefined : end).trim() };
}

function createContext(tree: Tree, findings: MissingTargetFinding[]): Context {
  const files = new Set(tree.paths);
  const dirs = new Set<string>(['.', '']);
  for (const path of tree.paths) {
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) dirs.add(dir);
  }
  const has = (path: string): boolean => files.has(path) || dirs.has(path);
  const hasModule = (path: string): boolean => {
    const stem = path.replace(/\.([cm]?)js$/, '');
    return EXTENSIONS.some((ext) => files.has(path + ext)) || (stem !== path && ['.ts', '.tsx', '.mts', '.cts'].some((ext) => files.has(stem + ext)));
  };
  const provides = (path: string): boolean => {
    if (has(path) || hasModule(path)) return true;
    if (!/(?:^|\/)dist(?:\/|$)/.test(path)) return false;
    const inPackage = path.replace(/(^|\/)dist(?=\/|$)/, '$1src');
    if (has(inPackage) || hasModule(inPackage)) return true;
    // 저장소 루트의 dist 는 패키지 산출물을 옮겨 만든다.
    return path.startsWith('dist/') && tree.paths.some((p) => /^packages\/[^/]+\/src\//.test(p)
      && p.replace(/^packages\/[^/]+\/src\//, 'dist/').replace(/\.ts$/, '.js') === path);
  };
  return { ...tree, has, isFile: (path) => files.has(path), provides, report: (rule, file, line, snippet) => findings.push({ rule, file, line, snippet }) };
}

function importsOf(path: string, text: string): ImportRef[] {
  const source = parseSource(path, text);
  const refs: ImportRef[] = [];
  const add = (node: ts.Node | undefined, typeOnly = false): void => {
    if (node && ts.isStringLiteralLike(node)) refs.push({ specifier: node.text, typeOnly, ...lineAt(source, node.getStart(source)) });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, node.importClause?.isTypeOnly);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return refs;
}

function workspaceNames(ctx: Context): Set<string> {
  const names = ctx.paths
    .filter((path) => /^(?:packages|apps)\/[^/]+\/package\.json$/.test(path))
    .map((path) => (JSON.parse(ctx.read(path)) as { name?: string }).name);
  return new Set(names.filter((name) => name !== undefined));
}

function checkImports(ctx: Context): void {
  const names = workspaceNames(ctx);
  const scopes = new Set([...names].filter((name) => name.startsWith('@memento/')).map(() => '@memento/'));
  for (const path of ctx.paths.filter(isSourceFile)) {
    for (const ref of importsOf(path, ctx.read(path))) {
      const { specifier } = ref;
      const target = specifier.replace(/\?.*$/, '');
      const missingFile = target.startsWith('.') && !ctx.provides(trimDot(posix.join(posix.dirname(path), target)));
      const missingPackage = [...scopes].some((scope) => specifier.startsWith(scope))
        && !names.has(specifier.split('/').slice(0, 2).join('/'));
      if (missingFile || missingPackage) ctx.report('import-missing', path, ref.line, ref.snippet);
    }
  }
}

function checkPackageScripts(ctx: Context): void {
  for (const path of ctx.paths.filter((p) => posix.basename(p) === 'package.json')) {
    const text = ctx.read(path);
    const { scripts = {} } = JSON.parse(text) as { scripts?: Record<string, string> };
    for (const [name, command] of Object.entries(scripts)) {
      const missing = [...command.matchAll(RUNNER)]
        .map((m) => trimDot(posix.join(posix.dirname(path), m[1] ?? '')))
        .some((target) => !target.startsWith('..') && !target.includes('node_modules/') && !ctx.provides(target));
      if (!missing) continue;
      const at = lineOf(text, Math.max(0, text.indexOf(`"${name}":`)));
      ctx.report('package-script-missing', path, at.line, at.snippet);
    }
  }
}

function checkWorkflows(ctx: Context): void {
  for (const path of ctx.paths.filter((p) => /^\.github\/workflows\/.+\.ya?ml$/.test(p))) {
    let pathsIndent = -1;
    ctx.read(path).split('\n').forEach((raw, i) => {
      const indent = raw.search(/\S/);
      if (indent < 0 || raw.trimStart().startsWith('#')) return;
      if (/^\s*paths:\s*$/.test(raw)) { pathsIndent = indent; return; }
      const item = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(raw)?.[1];
      if (pathsIndent >= 0 && (indent < pathsIndent || item === undefined)) pathsIndent = -1;
      const glob = pathsIndent >= 0 ? item : undefined;
      const globMissing = glob !== undefined && !glob.startsWith('!') && !ctx.paths.some((p) => matchesGlob(p, glob));
      const runMissing = glob === undefined
        && [...raw.matchAll(RUNNER)].some((m) => !(m[1] ?? '').includes('node_modules/') && !ctx.provides(trimDot(m[1] ?? '')));
      if (globMissing || runMissing) ctx.report('workflow-path-missing', path, i + 1, raw.trim());
    });
  }
}

interface CopyLine { sources: string[]; from: string | undefined; line: number; snippet: string; stage: number }

function copyLines(text: string): CopyLine[] {
  const out: CopyLine[] = [];
  let stage = -1;
  text.split('\n').forEach((raw, i) => {
    if (/^\s*FROM\s/i.test(raw)) stage += 1;
    if (!/^\s*COPY\s/i.test(raw) || raw.trimEnd().endsWith('\\')) return;
    const words = raw.trim().split(/\s+/).slice(1);
    const from = words.find((w) => w.startsWith('--from='))?.slice('--from='.length);
    out.push({ sources: words.filter((w) => !w.startsWith('--')).slice(0, -1), from, line: i + 1, snippet: raw.trim(), stage });
  });
  return out;
}

/** 이미지 안 `/app/...` 경로를 저장소 경로로 바꾼다. 저장소와 무관한 경로는 undefined. */
function repoPathOfCopy(copy: CopyLine, source: string): string | undefined {
  const path = copy.from === undefined ? source : /^\/app\/(.+)$/.exec(source)?.[1];
  return path === undefined || path.startsWith('node_modules') || path.includes('$') ? undefined : trimDot(path);
}

function checkDockerfiles(ctx: Context): void {
  for (const path of ctx.paths.filter((p) => /(?:^|\/)Dockerfile(?:\.[\w-]+)?$/.test(p) && !p.includes('/'))) {
    for (const copy of copyLines(ctx.read(path))) {
      const missing = copy.sources
        .map((source) => repoPathOfCopy(copy, source))
        .some((p) => p !== undefined && !(p.includes('*') ? ctx.paths.some((q) => matchesGlob(q, p)) : p === 'dist' || ctx.provides(p)));
      if (missing) ctx.report('docker-copy-missing', path, copy.line, copy.snippet);
    }
  }
}

const under = (path: string, prefixes: readonly string[]): boolean =>
  prefixes.some((prefix) => prefix === '.' || path === prefix || path.startsWith(`${prefix}/`));

function checkNpmFiles(ctx: Context): void {
  if (!ctx.has('package.json')) return;
  const { files } = JSON.parse(ctx.read('package.json')) as { files?: string[] };
  if (!files) return;
  const shipped = files.map(trimDot);
  for (const path of ctx.paths.filter((p) => isSourceFile(p) && !isTestFile(p) && under(p, shipped))) {
    const text = ctx.read(path);
    const source = parseSource(path, text);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node)) {
        const targets = node.text.startsWith('.')
          ? [trimDot(posix.join(posix.dirname(path), node.text))]
          : [...node.text.matchAll(REPO_PATH)].map((m) => m[1] ?? '');
        if (targets.some((t) => ctx.isFile(t) && !under(t, shipped))) {
          const at = lineAt(source, node.getStart(source));
          ctx.report('npm-file-not-shipped', path, at.line, at.snippet);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
}

function checkImageCommands(ctx: Context): void {
  if (!ctx.has('Dockerfile') || !ctx.has('package.json')) return;
  const copies = copyLines(ctx.read('Dockerfile'));
  const last = Math.max(...copies.map((c) => c.stage));
  const shipped = copies.filter((c) => c.stage === last)
    .flatMap((c) => c.sources.map((s) => repoPathOfCopy(c, s)))
    .filter((p) => p !== undefined);
  const { scripts = {} } = JSON.parse(ctx.read('package.json')) as { scripts?: Record<string, string> };
  const visited = new Set<string>();
  /** 명령 파일에서 상대 import 를 끝까지 따라가며 이미지 밖을 가리키는 줄을 적는다. */
  const follow = (path: string): void => {
    if (visited.has(path)) return;
    visited.add(path);
    for (const ref of importsOf(path, ctx.read(path))) {
      if (ref.typeOnly || !ref.specifier.startsWith('.')) continue;
      const resolved = trimDot(posix.join(posix.dirname(path), ref.specifier));
      if (!under(resolved, shipped)) {
        ctx.report('image-file-not-shipped', path, ref.line, ref.snippet);
        continue;
      }
      const next = [resolved, resolved.replace(/\.js$/, '.ts')].find((p) => ctx.isFile(p) && isSourceFile(p));
      if (next !== undefined) follow(next);
    }
  };
  const targets = new Set(Object.values(scripts).flatMap((c) => [...c.matchAll(RUNNER)].map((m) => trimDot(m[1] ?? ''))));
  for (const target of targets) {
    if (!/\.ts$/.test(target) || !ctx.has(target)) continue;
    const text = ctx.read(target);
    if (!OPENS_DB.test(text)) continue;
    if (!under(target, shipped)) {
      const manifest = ctx.read('package.json');
      const at = lineOf(manifest, manifest.indexOf(target));
      ctx.report('image-file-not-shipped', 'package.json', at.line, at.snippet);
      continue;
    }
    follow(target);
  }
}

export function checkMissingTargets(tree: Tree): MissingTargetFinding[] {
  const findings: MissingTargetFinding[] = [];
  const ctx = createContext(tree, findings);
  for (const check of [checkImports, checkPackageScripts, checkWorkflows, checkDockerfiles, checkNpmFiles, checkImageCommands]) check(ctx);
  return findings;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      root: { type: 'string', default: process.cwd() },
      format: { type: 'string', default: 'text' },
      ci: { type: 'boolean', default: false },
    },
  });
  const root = String(values.root);
  const paths = listTreeFiles(root);
  const findings = checkMissingTargets({ paths, read: (path) => readTreeFile(root, path) });
  process.exitCode = reportFindings('가리키는 파일 없음', paths.length, findings, {
    json: values.format === 'json',
    ci: Boolean(values.ci),
  });
}

if (isMain(import.meta.url)) main();
