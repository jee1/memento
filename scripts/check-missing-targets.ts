#!/usr/bin/env node
/**
 * 저장소 안의 글이 가리키는 파일이 그것이 도는 자리에 있는지 본다.
 *
 * - import-missing: 상대 경로 import 나 @memento/ workspace 패키지의 이름과 하위 경로
 * - package-script-missing: package.json scripts 가 부르는 파일
 * - workflow-path-missing: GitHub workflow 의 paths 필터와 실행 파일
 * - docker-copy-missing: 저장소 맨 위 Dockerfile COPY 의 원본(빌드 산출물은 소스 폴더로 바꿔 본다). 하위 폴더의 Dockerfile 은 빌드 기준 폴더를 알 수 없어 보지 않는다
 * - npm-file-not-shipped: npm `files` 로 나가는 스크립트가 안 나가는 저장소 파일을 가리킴
 * - image-file-not-shipped: DB 를 여는 npm 명령이 마지막 이미지에 없는 파일을 가리킴
 *
 * dist 는 빌드 산출물이라 같은 자리의 src 파일이 있으면 있다고 본다.
 * 일부러 없는 파일을 가리키는 줄은 EXPECTED 에 까닭과 함께 적는다.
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
  /** 확장자나 index 를 뺀 import 경로가 가리키는 파일 */
  resolveModule: (path: string) => string | undefined;
  /** import 가 닿는 파일이 있는가. index 없는 폴더는 치지 않고 dist 산출물은 친다 */
  providesModule: (path: string) => boolean;
  /** 파일, 폴더, dist 산출물까지 쳐서 있는가 */
  provides: (path: string) => boolean;
  report: (rule: MissingTargetRule, file: string, line: number, snippet: string) => void;
}

interface ImportRef {
  specifier: string;
  /** 타입만 가져와 실행할 때는 지워지는가 */
  typeOnly: boolean;
  line: number;
  snippet: string;
}

/** 실행 파일 뒤의 `watch` 와 옵션(`--import tsx`, `--no-warnings`)을 지나 첫 파일 인자를 잡는다. */
const RUNNER = /(?:^|[\s;&|"'(])(?:node|tsx|bash|sh|python3)(?:\s+watch)?(?:\s+-{1,2}\w[\w-]*(?:=\S+)?(?:\s+(?!-|\S+\.(?:ts|js|mjs|cjs|sh|py)\b)[\w@./-]+(?=\s))?)*\s+((?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:ts|js|mjs|cjs|sh|py))\b/g;
const CHANGE_DIR = /(?:^|[\s;&|"'(])cd\s+([\w@.-][\w@./-]*)/g;
const REPO_PATH = /\b((?:packages|apps|scripts|static|config|src)\/[\w@./-]+\.(?:ts|js|mjs|cjs|sh|json))\b/g;
const OPENS_DB = /\b(?:resolveDbPath|openDb|openReadonlyDatabase|initializeDatabase|createMementoCore|DB_PATH|better-sqlite3)\b/;
/** 이 명령 뒤에 도는 것은 소스를 빌드하므로 dist 만 담은 이미지에서 쓰는 명령이 아니다. */
const BUILDS_FIRST = /\bnpm run build\b/;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.d.ts', '/index.ts', '/index.js', '/package.json'];

/** 없는 줄 알면서 가리키는 줄. 규칙, 파일, 줄의 글이 모두 같을 때만 뺀다. 줄이 바뀌면 다시 지적한다. */
const EXPECTED: readonly { rule: MissingTargetRule; file: string; snippet: string; reason: string }[] = [
  {
    rule: 'npm-file-not-shipped',
    file: 'scripts/lib/postinstall-db-init.js',
    snippet: "'packages/memento-core/src/infrastructure/database/sqlite/init.ts';",
    reason: '이 파일이 있으면 저장소 체크아웃, 없으면 npm 설치본으로 가르는 표식이다. 실행하지 않는다.',
  },
];

const DIST = /(^|\/)dist(?=\/|$)/;
const sourceOfDist = (path: string): string => path.replace(DIST, '$1src');
const trimDot = (path: string): string => posix.normalize(path).replace(/^\.\//, '').replace(/\/$/, '');

/** 깨진 JSON 은 알리고 빈 값으로 넘겨 나머지 검사를 잇는다. */
function readManifest(tree: Tree, path: string): { name?: string; files?: string[]; scripts?: Record<string, string> } {
  try {
    return JSON.parse(tree.read(path)) as ReturnType<typeof readManifest>;
  } catch {
    process.stderr.write(`${path}: JSON 을 읽지 못해 건너뜁니다.\n`);
    return {};
  }
}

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
  const resolveModule = (path: string): string | undefined => {
    const stem = path.replace(/\.([cm]?)js$/, '');
    const swapped = stem === path ? [] : ['.ts', '.tsx', '.mts', '.cts'].map((ext) => stem + ext);
    return [...EXTENSIONS.map((ext) => path + ext), ...swapped].find((candidate) => files.has(candidate));
  };
  const orBuilt = (exists: (path: string) => boolean) => (path: string): boolean => {
    if (exists(path)) return true;
    if (!DIST.test(path)) return false;
    if (exists(sourceOfDist(path))) return true;
    // 저장소 루트의 dist 는 패키지 산출물을 옮겨 만든다.
    return path.startsWith('dist/') && tree.paths.some((p) => /^packages\/[^/]+\/src\//.test(p)
      && p.replace(/^packages\/[^/]+\/src\//, 'dist/').replace(/\.ts$/, '.js') === path);
  };
  const providesModule = orBuilt((path) => resolveModule(path) !== undefined);
  const provides = orBuilt((path) => has(path) || resolveModule(path) !== undefined);
  const report: Context['report'] = (rule, file, line, snippet) => {
    if (!EXPECTED.some((e) => e.rule === rule && e.file === file && e.snippet === snippet)) findings.push({ rule, file, line, snippet });
  };
  return { ...tree, has, isFile: (path) => files.has(path), resolveModule, providesModule, provides, report };
}

/** `import { type A }` 처럼 이름마다 type 이 붙어 남는 것이 없는가 */
function onlyTypeNames(names: ts.Node | undefined): boolean {
  return names !== undefined && (ts.isNamedImports(names) || ts.isNamedExports(names))
    && names.elements.length > 0 && names.elements.every((element) => element.isTypeOnly);
}

function importsOf(path: string, text: string): ImportRef[] {
  const source = parseSource(path, text);
  const refs: ImportRef[] = [];
  const add = (node: ts.Node | undefined, typeOnly = false): void => {
    if (node && ts.isStringLiteralLike(node)) refs.push({ specifier: node.text, typeOnly, ...lineAt(source, node.getStart(source)) });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      add(node.moduleSpecifier, clause?.isTypeOnly || (clause?.name === undefined && onlyTypeNames(clause?.namedBindings)));
    } else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly || onlyTypeNames(node.exportClause));
    else if (ts.isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, true);
    else if (ts.isExternalModuleReference(node)) add(node.expression, ts.isImportEqualsDeclaration(node.parent) && node.parent.isTypeOnly);
    else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return refs;
}

/** @memento/ workspace 패키지 이름과 그 폴더 */
function workspaceDirs(ctx: Context): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const path of ctx.paths.filter((p) => /^(?:packages|apps)\/[^/]+\/package\.json$/.test(p))) {
    const { name } = readManifest(ctx, path);
    if (name?.startsWith('@memento/')) dirs.set(name, posix.dirname(path));
  }
  return dirs;
}

function checkImports(ctx: Context): void {
  const workspaces = workspaceDirs(ctx);
  const isMissing = (path: string, target: string): boolean => {
    if (target.startsWith('.')) return !ctx.providesModule(trimDot(posix.join(posix.dirname(path), target)));
    if (workspaces.size === 0 || !target.startsWith('@memento/')) return false;
    const [scope, name, ...rest] = target.split('/');
    const dir = workspaces.get(`${scope}/${name}`);
    if (dir === undefined) return true;
    // 시험은 exports 에 없는 하위 경로도 vitest alias 로 쓰므로 소스가 있는지만 본다.
    const sub = rest.join('/');
    return sub !== '' && !ctx.providesModule(`${dir}/dist/${sub}`) && !ctx.providesModule(`${dir}/${sub}`);
  };
  for (const path of ctx.paths.filter(isSourceFile)) {
    for (const ref of importsOf(path, ctx.read(path))) {
      if (isMissing(path, ref.specifier.replace(/\?.*$/, ''))) ctx.report('import-missing', path, ref.line, ref.snippet);
    }
  }
}

/** 글에 적힌 실행 대상 가운데 어느 기준 폴더에도 없는 것이 있는가 */
function runsMissing(ctx: Context, text: string, baseDirs: readonly string[]): boolean {
  return [...text.matchAll(RUNNER)].map((m) => m[1] ?? '').filter((target) => !target.includes('node_modules/')).some((target) => {
    const candidates = baseDirs.map((dir) => trimDot(posix.join(dir, target)));
    return !candidates.some((path) => path.startsWith('..') || ctx.provides(path));
  });
}

const changedDirs = (text: string): string[] => [...text.matchAll(CHANGE_DIR)].map((m) => m[1] ?? '');

function checkPackageScripts(ctx: Context): void {
  for (const path of ctx.paths.filter((p) => posix.basename(p) === 'package.json')) {
    const base = posix.dirname(path);
    for (const [name, command] of Object.entries(readManifest(ctx, path).scripts ?? {})) {
      if (!runsMissing(ctx, command, [base, ...changedDirs(command).map((dir) => posix.join(base, dir))])) continue;
      const text = ctx.read(path);
      const at = lineOf(text, Math.max(0, text.indexOf(`"${name}":`)));
      ctx.report('package-script-missing', path, at.line, at.snippet);
    }
  }
}

const unquote = (text: string): string => text.trim().replace(/^(['"])(.*)\1$/, '$2');

function checkWorkflows(ctx: Context): void {
  const globMissing = (glob: string): boolean => glob !== '' && !glob.startsWith('!') && !ctx.paths.some((p) => matchesGlob(p, glob));
  for (const path of ctx.paths.filter((p) => /^\.github\/workflows\/.+\.ya?ml$/.test(p))) {
    const rows = ctx.read(path).split('\n');
    // working-directory 와 cd 는 run 의 다른 줄에 오기도 하므로 같은 파일에 적힌 폴더를 모두 후보로 본다.
    const workDirs = ['.', ...rows.flatMap((row) => /^\s*(?:-\s*)?working-directory:\s*([^#]+)/.exec(row)?.[1] ?? []).map(unquote), ...rows.flatMap(changedDirs)];
    let pathsIndent = -1;
    rows.forEach((raw, i) => {
      const indent = raw.search(/\S/);
      if (indent < 0 || raw.trimStart().startsWith('#')) return;
      const key = /^\s*paths(?:-ignore)?:\s*(?:\[(.*)\]\s*)?(?:#.*)?$/.exec(raw);
      if (key) {
        pathsIndent = key[1] === undefined ? indent : -1;
        if ((key[1] ?? '').split(',').map(unquote).some(globMissing)) ctx.report('workflow-path-missing', path, i + 1, raw.trim());
        return;
      }
      const item = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(raw)?.[1];
      if (pathsIndent >= 0 && (indent < pathsIndent || item === undefined)) pathsIndent = -1;
      const missing = pathsIndent >= 0 && item !== undefined ? globMissing(item) : runsMissing(ctx, raw, workDirs);
      if (missing) ctx.report('workflow-path-missing', path, i + 1, raw.trim());
    });
  }
}

interface CopyLine { sources: string[]; from: string | undefined; line: number; snippet: string; stage: number }

/** `\` 로 이은 줄을 한 명령으로 합친다. 줄 번호는 첫 줄이다. 사이에 낀 주석과 빈 줄은 Docker 처럼 버린다. */
function dockerCommands(text: string): { command: string; line: number; snippet: string }[] {
  const out: { command: string; line: number; snippet: string }[] = [];
  let open = false;
  text.split('\n').forEach((raw, i) => {
    const row = raw.trim();
    if (row === '' || row.startsWith('#')) return;
    const part = row.replace(/\\$/, ' ');
    const last = out.at(-1);
    if (open && last) last.command += part;
    else out.push({ command: part, line: i + 1, snippet: row });
    open = row.endsWith('\\');
  });
  return out;
}

/** COPY 들과, 마지막 단계가 `FROM <앞 단계>` 로 이어받은 단계까지의 번호 */
function readDockerfile(text: string): { copies: CopyLine[]; finalStages: Set<number> } {
  const copies: CopyLine[] = [];
  const stages: { base: string; name: string | undefined }[] = [];
  for (const { command, line, snippet } of dockerCommands(text)) {
    const stageLine = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(command);
    if (stageLine) stages.push({ base: (stageLine[1] ?? '').toLowerCase(), name: stageLine[2]?.toLowerCase() });
    const args = /^COPY\s+((?:--\S+\s+)*)(.+)$/i.exec(command);
    if (!args) continue;
    const from = /--from=(\S+)/.exec(args[1] ?? '')?.[1];
    const rest = (args[2] ?? '').trim();
    const words = rest.startsWith('[') ? [...rest.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '') : rest.split(/\s+/);
    // `COPY <<EOF` 는 파일이 아니라 이어지는 글을 넣는다.
    copies.push({ sources: words.slice(0, -1).filter((w) => !w.startsWith('<<')), from, line, snippet, stage: stages.length - 1 });
  }
  const finalStages = new Set<number>();
  for (let i = stages.length - 1; i >= 0;) {
    finalStages.add(i);
    const { base } = stages[i] ?? {};
    i = stages.slice(0, i).findLastIndex((stage) => stage.name === base);
  }
  return { copies, finalStages };
}

/** 이미지 안 `/app/...` 경로를 저장소 경로로 바꾼다. 저장소와 무관한 경로는 undefined. */
function repoPathOfCopy(copy: CopyLine, source: string): string | undefined {
  const path = copy.from === undefined ? source : /^\/app\/(.+)$/.exec(source)?.[1];
  return path === undefined || path.startsWith('node_modules') || path.includes('$') ? undefined : trimDot(path);
}

function checkDockerfiles(ctx: Context): void {
  for (const path of ctx.paths.filter((p) => /(?:^|\/)Dockerfile(?:\.[\w-]+)?$/.test(p) && !p.includes('/'))) {
    for (const copy of readDockerfile(ctx.read(path)).copies) {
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
  const { files } = readManifest(ctx, 'package.json');
  if (!files) return;
  const matches = (path: string, pattern: string): boolean => under(path, [pattern]) || matchesGlob(path, pattern) || matchesGlob(path, `${pattern}/**`);
  const kept = files.filter((file) => !file.startsWith('!')).map(trimDot);
  const dropped = files.filter((file) => file.startsWith('!')).map((file) => trimDot(file.slice(1)));
  const isShipped = (path: string): boolean => kept.some((p) => matches(path, p)) && !dropped.some((p) => matches(path, p));
  for (const path of ctx.paths.filter((p) => isSourceFile(p) && !isTestFile(p) && isShipped(p))) {
    const text = ctx.read(path);
    const source = parseSource(path, text);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        const targets = node.text.startsWith('.')
          ? [ctx.resolveModule(trimDot(posix.join(posix.dirname(path), node.text))) ?? '']
          : [...node.text.matchAll(REPO_PATH)].map((m) => m[1] ?? '');
        if (targets.some((t) => ctx.isFile(t) && !isShipped(t))) {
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
  const { copies, finalStages } = readDockerfile(ctx.read('Dockerfile'));
  const shipped = copies.filter((c) => finalStages.has(c.stage))
    .flatMap((c) => c.sources.map((s) => repoPathOfCopy(c, s)))
    .filter((p) => p !== undefined);
  const { scripts = {} } = readManifest(ctx, 'package.json');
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
      const next = ctx.resolveModule(resolved);
      if (next !== undefined && isSourceFile(next)) follow(next);
    }
  };
  const targets = new Set(Object.values(scripts).flatMap((command) => [...command.matchAll(RUNNER)]
    .filter((m) => !BUILDS_FIRST.test(command.slice(0, m.index)))
    .map((m) => trimDot(m[1] ?? ''))));
  for (const target of targets) {
    // 공용 도우미가 DB 함수를 다시 내보내므로, DB 를 여는지는 명령 파일의 글로만 가른다.
    // 산출물은 저장소에 없으므로 같은 자리의 소스를 읽는다.
    const source = ctx.isFile(target) ? target : ctx.resolveModule(sourceOfDist(target));
    if (source === undefined || !isSourceFile(source) || !OPENS_DB.test(ctx.read(source))) continue;
    if (under(target, shipped)) {
      if (source === target) follow(target);
      continue;
    }
    const manifest = ctx.read('package.json');
    const at = lineOf(manifest, manifest.indexOf(target));
    ctx.report('image-file-not-shipped', 'package.json', at.line, at.snippet);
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
