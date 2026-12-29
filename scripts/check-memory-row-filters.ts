#!/usr/bin/env node
/**
 * 기억과 벡터를 읽는 SQL 에 거를 조건이 빠진 자리를 찾는다.
 *
 * - missing-is-deleted: memory_item 을 읽으면서 지운 행을 거르지 않는다
 * - missing-projection-type: memory_embedding 을 읽으면서 벡터 종류를 거르지 않는다
 *
 * 조건은 SQL 글, 그 글을 감싼 가장 가까운 함수(없으면 그 문장), 끼워 넣은 같은 파일 상수 안에 있으면 된다.
 * `+` 로 이은 글은 하나의 SQL 로 본다. memory_item 의 id 로 한 행만 집는 조회와 쓰는 SQL 은 보지 않는다.
 *
 * 사용법: npx tsx scripts/check-memory-row-filters.ts [--root=<폴더>] [--format=text|json] [--ci]
 */
import ts from 'typescript';
import { isMain, parseArgs } from './lib/cli.js';
import {
  isSourceFile, isTestFile, lineAt, listTreeFiles, parseSource, readTreeFile, reportFindings,
  type RuleFinding,
} from './lib/source-scan.js';

export type RowFilterRule = 'missing-is-deleted' | 'missing-projection-type';
export type RowFilterFinding = RuleFinding<RowFilterRule>;

const WRITE_SQL = /^\s*(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i;
const ID_EQUALS = /(?:\b(\w+)\.)?\bid\s*=\s*[?@:$]/gi;
const MEMORY_ITEM_ALIAS = /\b(?:FROM|JOIN)\s+memory_item\b(?:\s+(?:AS\s+)?(?!(?:WHERE|JOIN|ON|LEFT|INNER|CROSS|ORDER|GROUP|LIMIT|UNION|USING|SET)\b)(\w+))?/gi;
/** 조건을 만들어 주는 도우미 호출. 예: buildMemoryFilterSql(...) */
const FILTER_HELPER = /\b\w*(?:FilterSql|notDeleted)\w*\s*\(/i;
const SKIP_DIR = /(?:^|\/)(?:migrations?|archive)\//;

const RULES: ReadonlyArray<{ rule: RowFilterRule; from: RegExp; satisfied: (sql: string, scope: string) => boolean }> = [
  {
    rule: 'missing-is-deleted',
    from: /\b(?:FROM|JOIN)\s+memory_item\b/i,
    satisfied: (sql, scope) => picksOneMemory(sql) || /is_deleted/i.test(scope) || FILTER_HELPER.test(scope),
  },
  {
    rule: 'missing-projection-type',
    from: /\b(?:FROM|JOIN)\s+memory_embedding\b/i,
    satisfied: (_sql, scope) => /projection_type/i.test(scope),
  },
];

/** memory_item 자신의 id 로 한 행만 집는가. 같이 묶은 다른 표의 id 조건은 쳐 주지 않는다. */
function picksOneMemory(sql: string): boolean {
  const aliases = new Set([...sql.matchAll(MEMORY_ITEM_ALIAS)].map((m) => (m[1] ?? 'memory_item').toLowerCase()));
  return [...sql.matchAll(ID_EQUALS)].some((m) => m[1] === undefined || aliases.has(m[1].toLowerCase()));
}

/** 조건을 찾아볼 범위. 함수 밖의 SQL 은 그 문장이나 클래스 속성까지만 본다. */
function enclosingScope(node: ts.Node): ts.Node {
  for (let cur = node; cur.parent; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) return cur;
  }
  let cur = node;
  while (cur.parent && !ts.isStatement(cur) && !ts.isPropertyDeclaration(cur)) cur = cur.parent;
  return cur;
}

const isText = (node: ts.Node): node is ts.StringLiteralLike | ts.TemplateExpression =>
  ts.isStringLiteralLike(node) || ts.isTemplateExpression(node);
const isConcat = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

interface SqlPart { text: string; start: number }

/** `+` 로 이은 식을 왼쪽부터 편다. 글자는 따옴표를 떼고, 나머지는 소스 글을 그대로 둔다. */
function sqlParts(node: ts.Expression, source: ts.SourceFile): SqlPart[] {
  if (isConcat(node)) return [...sqlParts(node.left, source), ...sqlParts(node.right, source)];
  if (ts.isParenthesizedExpression(node)) return sqlParts(node.expression, source);
  const start = node.getStart(source);
  return isText(node)
    ? [{ text: source.text.slice(start + 1, node.end - 1), start: start + 1 }]
    : [{ text: source.text.slice(start, node.end), start }];
}

/** 이은 글의 index 를 소스 위치로 바꾼다. */
function positionOf(parts: readonly SqlPart[], index: number): number {
  let left = index;
  for (const part of parts) {
    if (left < part.text.length) return part.start + left;
    left -= part.text.length;
  }
  return parts[0]?.start ?? 0;
}

function fileConstants(source: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  for (const statement of source.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer) out.set(name.text, initializer.getText(source));
    }
  }
  return out;
}

/** SQL 에 끼워 넣은 이름 가운데 같은 파일 맨 위 상수의 글. */
function insertedConstants(node: ts.Node, constants: ReadonlyMap<string, string>): string {
  const found: string[] = [];
  const visit = (child: ts.Node): void => {
    const text = ts.isIdentifier(child) ? constants.get(child.text) : undefined;
    if (text !== undefined) found.push(text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found.join('\n');
}

export function checkMemoryRowFilters(file: string, text: string): RowFilterFinding[] {
  const source = parseSource(file, text);
  const constants = fileConstants(source);
  const findings: RowFilterFinding[] = [];
  const visit = (node: ts.Node): void => {
    if (!isText(node) && !isConcat(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    const parts = sqlParts(node, source);
    const sql = parts.map((part) => part.text).join('');
    if (!/\bSELECT\b/i.test(sql) || WRITE_SQL.test(sql)) return;
    const scope = `${enclosingScope(node).getText(source)}\n${insertedConstants(node, constants)}`;
    for (const { rule, from, satisfied } of RULES) {
      const at = from.exec(sql);
      if (at && !satisfied(sql, scope)) findings.push({ rule, file, ...lineAt(source, positionOf(parts, at.index)) });
    }
  };
  visit(source);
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
  const paths = listTreeFiles(root).filter((path) => isSourceFile(path) && !isTestFile(path) && !SKIP_DIR.test(path));
  const findings = paths.flatMap((path) => checkMemoryRowFilters(path, readTreeFile(root, path)));
  process.exitCode = reportFindings('거를 조건 빠진 SQL', paths.length, findings, {
    json: values.format === 'json',
    ci: Boolean(values.ci),
  });
}

if (isMain(import.meta.url)) main();
