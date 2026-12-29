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

/** `.catch(f)` 나 `.then(ok, fail)` 로 끝나는 promise 사슬인가. 뒤에 `.finally` 만 더 붙는 것은 괜찮다. */
function chainHandlesRejection(expr: ts.Expression): boolean {
  let cur: ts.Expression = expr;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const name = cur.expression.name.text;
    if (name === 'catch' || (name === 'then' && cur.arguments.length >= 2)) return true;
    if (name !== 'finally') return false;
    cur = cur.expression.expression;
  }
  return false;
}

/** `f().catch(a).then(b)` 사슬이 시작한 호출 `f()`. */
function chainOrigin(call: ts.CallExpression): ts.CallExpression {
  let cur = call;
  while (ts.isPropertyAccessExpression(cur.expression) && ['then', 'catch', 'finally'].includes(cur.expression.name.text)
    && ts.isCallExpression(cur.expression.expression)) {
    cur = cur.expression.expression;
  }
  return cur;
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

function firstAwait(fn: FunctionNode): ts.Node | undefined {
  let found: ts.Node | undefined;
  someInBody(fn, (node) => {
    if (ts.isAwaitExpression(node)) found = node;
    return found !== undefined;
  });
  return found;
}

const returns = (node: ts.Statement): boolean =>
  ts.isReturnStatement(node) || (ts.isBlock(node) && node.statements.some(ts.isReturnStatement));

/** 앞 회차가 돌 때 다시 들어갈 수 있는가: 첫 await 앞에서 돌아가거나 그 await 를 감싼 「도는 중」 조건이 없다. */
function mayOverlap(fn: FunctionNode): boolean {
  const first = firstAwait(fn);
  if (!first) return false;
  return !someInBody(fn, (node) => ts.isIfStatement(node) && node.pos < first.pos
    && IN_FLIGHT.test(node.expression.getText().replace(/[\w.?]+\.(?:length|size)\b/g, ''))
    && (returns(node.thenStatement) || node.end >= first.end));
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

/** 감싼 함수의 매개변수나 함수가 아닌 지역 변수로 받은 이름인가. 그 이름의 정의는 트리에서 찾을 수 없다. */
function isLocalValue(id: ts.Identifier): boolean {
  const declares = (d: ts.ParameterDeclaration | ts.VariableDeclaration): boolean => {
    if (ts.isIdentifier(d.name)) return d.name.text === id.text && !isFunctionNode(d.initializer);
    return d.name.elements.some((e) => ts.isBindingElement(e) && ts.isIdentifier(e.name) && e.name.text === id.text);
  };
  for (let cur: ts.Node = id; cur.parent; cur = cur.parent) {
    if (ts.isFunctionLike(cur) && cur.parameters.some(declares)) return true;
    if (ts.isBlock(cur) && cur.statements.some((s) => ts.isVariableStatement(s) && s.declarationList.declarations.some(declares))) return true;
  }
  return false;
}

/** 부른 이름의 정의. 모두 async 일 때만 돌려준다. */
function asyncDefinitions(call: ts.CallExpression, index: FunctionIndex): FunctionNode[] {
  const name = calleeName(call.expression);
  const defs = name === undefined || (ts.isIdentifier(call.expression) && isLocalValue(call.expression)) ? [] : index.get(name) ?? [];
  return defs.every(isAsync) ? defs : [];
}

function mayRejectUnhandled(call: ts.CallExpression, index: FunctionIndex): boolean {
  if (chainHandlesRejection(call)) return false;
  const origin = chainOrigin(call);
  return rejectsInPlace(origin) || asyncDefinitions(origin, index).some(mayReject);
}

/** `() => flush()` 처럼 async 가 아닌 화살표 콜백이 그대로 돌려주는 호출. 타이머와 리스너는 그 promise 를 버린다. */
function returnedCall(callback: FunctionNode): ts.CallExpression | undefined {
  return !isAsync(callback) && callback.body && ts.isCallExpression(callback.body) ? callback.body : undefined;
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
      if (name === 'setInterval' && mayOverlap(callback)) rules.push('async-interval-overlap');
      if (mayReject(callback)) rules.push('async-callback-unhandled');
    }
    const returned = callback && returnedCall(callback);
    if (returned) {
      if (name === 'setInterval' && asyncDefinitions(returned, index).some(mayOverlap)) rules.push('async-interval-overlap');
      if (mayRejectUnhandled(returned, index)) rules.push('async-callback-unhandled');
    }
    return rules;
  }
  return isDetached(call) && mayRejectUnhandled(call, index) ? ['detached-call-unhandled'] : rules;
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
