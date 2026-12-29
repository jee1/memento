#!/usr/bin/env node
/**
 * 기억과 벡터를 읽는 SQL 에 거를 조건이 빠진 자리를 찾는다.
 *
 * - missing-is-deleted: memory_item 을 읽으면서 지운 행을 거르지 않는다
 * - missing-projection-type: memory_embedding 을 읽으면서 벡터 종류를 거르지 않는다
 *
 * 조건은 SQL 글이나 그 글을 감싼 가장 가까운 함수 안에 있으면 된다. `id = ?` 로 한 행만 집는
 * memory_item 조회와 쓰는 SQL 은 보지 않는다.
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

const WRITE_SQL = /^[`'"\s]*(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i;
const ONE_ROW = /\b(?:\w+\.)?id\s*=\s*\?/i;
/** 조건을 만들어 주는 도우미 호출. 예: buildMemoryFilterSql(...) */
const FILTER_HELPER = /\b\w*(?:FilterSql|notDeleted)\w*\s*\(/i;
const SKIP_DIR = /(?:^|\/)(?:migrations?|archive)\//;

const RULES: ReadonlyArray<{ rule: RowFilterRule; from: RegExp; satisfied: (sql: string, scope: string) => boolean }> = [
  {
    rule: 'missing-is-deleted',
    from: /\b(?:FROM|JOIN)\s+memory_item\b/i,
    satisfied: (sql, scope) => ONE_ROW.test(sql) || /is_deleted/i.test(scope) || FILTER_HELPER.test(scope),
  },
  {
    rule: 'missing-projection-type',
    from: /\b(?:FROM|JOIN)\s+memory_embedding\b/i,
    satisfied: (_sql, scope) => /projection_type/i.test(scope),
  },
];

function enclosingScope(node: ts.Node): ts.Node {
  let cur = node;
  while (cur.parent && !ts.isFunctionLike(cur)) cur = cur.parent;
  return cur;
}

export function checkMemoryRowFilters(file: string, text: string): RowFilterFinding[] {
  const source = parseSource(file, text);
  const findings: RowFilterFinding[] = [];
  const visit = (node: ts.Node): void => {
    if (!ts.isStringLiteralLike(node) && !ts.isTemplateExpression(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    const start = node.getStart(source);
    const sql = text.slice(start, node.end);
    if (!/\bSELECT\b/i.test(sql) || WRITE_SQL.test(sql)) return;
    const scope = enclosingScope(node).getText(source);
    for (const { rule, from, satisfied } of RULES) {
      const at = from.exec(sql);
      if (at && !satisfied(sql, scope)) findings.push({ rule, file, ...lineAt(source, start + at.index) });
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
