#!/usr/bin/env node
/**
 * 띄워 놓고 끝을 챙기지 않은 비동기 일을 찾는다.
 *
 * - interval-handle-dropped: setInterval 이 돌려준 손잡이를 버려 멈출 길이 없다
 * - async-interval-overlap: setInterval 콜백이 await 하는데 앞 회차가 도는지 안 본다
 * - async-callback-unhandled: 타이머나 이벤트에 넘긴 async 함수의 거부를 받는 곳이 없다
 * - detached-call-unhandled: await 도 .catch 도 없이 부른 async 함수가 거부될 수 있다
 *
 * 함수가 async 인지는 트리 안의 같은 이름 정의로만 판단한다(타입 정보 없음).
 *
 * 사용법: npx tsx scripts/check-detached-async.ts [--root=<폴더>] [--format=text|json] [--ci]
 */
import ts from 'typescript';
import { isMain, parseArgs } from './lib/cli.js';
import {
  isSourceFile, isTestFile, lineAt, listTreeFiles, parseSource, readTreeFile, reportFindings,
  type RuleFinding,
} from './lib/source-scan.js';

export type DetachedAsyncRule =
  | 'interval-handle-dropped'
  | 'async-interval-overlap'
  | 'async-callback-unhandled'
  | 'detached-call-unhandled';
export type DetachedAsyncFinding = RuleFinding<DetachedAsyncRule>;

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
/** 이름마다 트리 안의 모든 정의. 하나라도 async 가 아니면 그 이름은 판단하지 않는다. */
type FunctionIndex = Map<string, FunctionNode[]>;

const TIMER = new Set(['setInterval', 'setTimeout', 'setImmediate']);
const LISTENER = new Set(['on', 'once', 'addListener', 'prependListener']);
const IN_FLIGHT = /running|in_?flight|busy|processing|pending|executing|locked/i;

function isFunctionNode(node: ts.Node | undefined): node is FunctionNode {
  return node !== undefined && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node) || ts.isMethodDeclaration(node));
}

function isAsync(fn: FunctionNode): boolean {
  return fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
}

/** 함수 본문을 훑되 안쪽 함수로는 들어가지 않는다. visit 이 true 를 돌려주면 멈춘다. */
function someInBody(fn: FunctionNode, visit: (node: ts.Node) => boolean): boolean {
  const walk = (node: ts.Node): boolean =>
    visit(node) || (!ts.isFunctionLike(node) && (ts.forEachChild(node, (child) => walk(child) || undefined) ?? false));
  return fn.body !== undefined && walk(fn.body);
}

function insideHandledTry(node: ts.Node, fn: FunctionNode): boolean {
  for (let cur: ts.Node = node; cur !== fn && cur.parent; cur = cur.parent) {
    if (ts.isTryStatement(cur.parent) && cur.parent.tryBlock === cur && cur.parent.catchClause) return true;
  }
  return false;
}

function calleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined;
}

/** `.catch(f)` 나 `.then(ok, fail)` 로 끝나는 promise 사슬인가. */
function chainHandlesRejection(expr: ts.Expression): boolean {
  let cur: ts.Expression = expr;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const name = cur.expression.name.text;
    if (name === 'catch' || (name === 'then' && cur.arguments.length >= 2)) return true;
    if (name !== 'then' && name !== 'finally') return false;
    cur = cur.expression.expression;
  }
  return false;
}

/** 거부될 수 있는가: try/catch 밖에 await, throw, 함수 호출 반환이 있다. */
function mayReject(fn: FunctionNode): boolean {
  if (fn.body && !ts.isBlock(fn.body)) return !chainHandlesRejection(fn.body);
  return someInBody(fn, (node) => {
    const risky = (ts.isAwaitExpression(node) && !chainHandlesRejection(node.expression))
      || ts.isThrowStatement(node)
      || (ts.isReturnStatement(node) && node.expression !== undefined && ts.isCallExpression(node.expression)
        && !chainHandlesRejection(node.expression));
    return risky && !insideHandledTry(node, fn);
  });
}

function hasInFlightGuard(fn: FunctionNode): boolean {
  return someInBody(fn, (node) => ts.isIfStatement(node) && IN_FLIGHT.test(node.expression.getText()));
}

function awaits(fn: FunctionNode): boolean {
  return someInBody(fn, ts.isAwaitExpression);
}

function indexFunctions(sources: ts.SourceFile[]): FunctionIndex {
  const index: FunctionIndex = new Map();
  const add = (name: string, fn: FunctionNode): void => {
    index.set(name, [...(index.get(name) ?? []), fn]);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body && node.name && ts.isIdentifier(node.name)) {
      add(node.name.text, node);
    } else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node))
      && ts.isIdentifier(node.name) && isFunctionNode(node.initializer)) {
      add(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  sources.forEach(visit);
  return index;
}

/** 넘긴 콜백의 정의. 이름만 넘겼으면 같은 파일에 정의가 하나일 때만 찾는다. */
function resolveCallback(arg: ts.Expression | undefined, index: FunctionIndex): FunctionNode | undefined {
  if (isFunctionNode(arg)) return arg;
  if (!arg || !ts.isIdentifier(arg)) return undefined;
  const local = (index.get(arg.text) ?? []).filter((fn) => fn.getSourceFile() === arg.getSourceFile());
  return local.length === 1 ? local[0] : undefined;
}

/** `setInterval(...).unref()` 처럼 손잡이를 어디에도 두지 않는가. */
function isResultDropped(call: ts.CallExpression): boolean {
  let cur: ts.Node = call;
  while (ts.isPropertyAccessExpression(cur.parent) && cur.parent.name.text === 'unref' && ts.isCallExpression(cur.parent.parent)) {
    cur = cur.parent.parent;
  }
  return ts.isExpressionStatement(cur.parent);
}

function isDetached(call: ts.CallExpression): boolean {
  if (ts.isVoidExpression(call.parent)) return true;
  return ts.isExpressionStatement(call.parent);
}

/** 그 자리에서 만든 promise: 바로 부른 async 함수식, 거부를 모아 올리는 Promise 조합. */
function rejectsInPlace(call: ts.CallExpression): boolean {
  let callee: ts.Expression = call.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  if (isFunctionNode(callee)) return isAsync(callee) && mayReject(callee);
  return ts.isPropertyAccessExpression(callee) && callee.expression.getText() === 'Promise'
    && ['all', 'race', 'any'].includes(callee.name.text);
}

/** 이름이 같은 정의가 모두 async 이고 그중 거부될 수 있는 것이 있는가. */
function callsRejectingAsync(call: ts.CallExpression, index: FunctionIndex): boolean {
  const name = calleeName(call.expression);
  const defs = name === undefined ? undefined : index.get(name);
  return defs !== undefined && defs.every(isAsync) && defs.some(mayReject);
}

function rulesForCall(call: ts.CallExpression, index: FunctionIndex): DetachedAsyncRule[] {
  const name = calleeName(call.expression) ?? '';
  const isTimer = TIMER.has(name);
  const isListener = LISTENER.has(name) && ts.isPropertyAccessExpression(call.expression);
  const rules: DetachedAsyncRule[] = [];
  if (isTimer || isListener) {
    if (name === 'setInterval' && isResultDropped(call)) rules.push('interval-handle-dropped');
    const callback = resolveCallback(call.arguments[isListener ? 1 : 0], index);
    if (callback && isAsync(callback)) {
      if (name === 'setInterval' && awaits(callback) && !hasInFlightGuard(callback)) rules.push('async-interval-overlap');
      if (mayReject(callback)) rules.push('async-callback-unhandled');
    }
    return rules;
  }
  if (!isDetached(call) || chainHandlesRejection(call)) return rules;
  return rejectsInPlace(call) || callsRejectingAsync(call, index) ? ['detached-call-unhandled'] : rules;
}

export function checkDetachedAsync(files: ReadonlyMap<string, string>): DetachedAsyncFinding[] {
  const sources = [...files].map(([path, text]) => parseSource(path, text));
  const index = indexFunctions(sources);
  const findings: DetachedAsyncFinding[] = [];
  for (const source of sources) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        for (const rule of rulesForCall(node, index)) {
          findings.push({ rule, file: source.fileName, ...lineAt(source, node.getStart(source)) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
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
  const paths = listTreeFiles(root).filter((path) => isSourceFile(path) && !isTestFile(path));
  const findings = checkDetachedAsync(new Map(paths.map((path) => [path, readTreeFile(root, path)])));
  process.exitCode = reportFindings('끝을 안 챙긴 비동기 일', paths.length, findings, {
    json: values.format === 'json',
    ci: Boolean(values.ci),
  });
}

if (isMain(import.meta.url)) main();
