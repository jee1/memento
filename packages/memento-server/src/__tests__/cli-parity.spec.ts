/**
 * #2091 memento-server 의 빌드되는 cli.ts 와 scripts/lib/cli-runtime.js 가 같은 규칙을 지키는지 맞춘다.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as built from '../scripts/lib/cli.js';
// @ts-expect-error 타입 선언이 없는 .js 모듈
import * as runtime from '../../../../scripts/lib/cli-runtime.js';

const INPUTS = [undefined, '', '  ', '~', '~/x/m.db', 'rel/m.db', '/abs/m.db'];

let savedDbPath: string | undefined;
let savedNodeEnv: string | undefined;
beforeEach(() => {
  savedDbPath = process.env.DB_PATH;
  savedNodeEnv = process.env.NODE_ENV;
  delete process.env.DB_PATH;
  process.env.NODE_ENV = 'test';
});
afterEach(() => {
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  process.env.NODE_ENV = savedNodeEnv;
  vi.restoreAllMocks();
});

it.each(INPUTS)('resolveDbPath(%j) matches cli-runtime', (input) => {
  expect(built.resolveDbPath(input)).toBe(runtime.resolveDbPath(input));
});

it('resolveDbPath() without argument matches cli-runtime when DB_PATH is unset', () => {
  expect(built.resolveDbPath()).toBe(runtime.resolveDbPath());
});

it('announceDbWrite writes the same stderr text', () => {
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  built.announceDbWrite('/x/m.db');
  runtime.announceDbWrite('/x/m.db');
  const [first, second] = spy.mock.calls.map((call) => String(call[0]));
  expect(first).toBe(second);
});
