import { describe, expect, it } from 'vitest';
import { checkDetachedAsync } from './check-detached-async.js';

function rules(text: string, extra: Record<string, string> = {}): string[] {
  return checkDetachedAsync(new Map([['a.ts', text], ...Object.entries(extra)])).map((f) => `${f.rule}:${f.file}:${f.line}`);
}

describe('checkDetachedAsync 잡는 예', () => {
  it('손잡이를 버린 setInterval', () => {
    expect(rules('setInterval(tick, 5);\nsetInterval(tick, 5).unref();')).toEqual([
      'interval-handle-dropped:a.ts:1',
      'interval-handle-dropped:a.ts:2',
    ]);
  });

  it('앞 회차를 안 보고 거부도 안 받는 async 주기 콜백', () => {
    expect(rules('const t = setInterval(async () => { await save(); }, 5);')).toEqual([
      'async-interval-overlap:a.ts:1',
      'async-callback-unhandled:a.ts:1',
    ]);
  });

  it('이름으로 넘긴 같은 파일의 async 함수', () => {
    expect(rules('const tick = async () => { await save(); };\nconst t = setTimeout(tick, 5);')).toEqual(['async-callback-unhandled:a.ts:2']);
  });

  it('catch 안에서 다시 던지는 이벤트 리스너', () => {
    expect(rules("bus.on('x', async () => { try { await save(); } catch (e) { throw e; } });")).toEqual(['async-callback-unhandled:a.ts:1']);
  });

  it('await 없이 부른 다른 파일의 async 함수', () => {
    expect(rules('void flush();\nflush();\nstore.flush();', { 'b.ts': 'export async function flush() { await write(); }' })).toEqual([
      'detached-call-unhandled:a.ts:1',
      'detached-call-unhandled:a.ts:2',
      'detached-call-unhandled:a.ts:3',
    ]);
  });

  it('바로 부른 async 함수식과 Promise.all', () => {
    expect(rules('void (async () => { await save(); })();\nvoid Promise.all(jobs);')).toEqual([
      'detached-call-unhandled:a.ts:1',
      'detached-call-unhandled:a.ts:2',
    ]);
  });
});

describe('checkDetachedAsync 안 잡는 예', () => {
  it('손잡이를 두고, 도는 중이면 돌아가고, 거부를 받는 주기 콜백', () => {
    const text = `const t = setInterval(async () => {
      if (running) return;
      running = true;
      try { await save(); } catch (e) { log(e); } finally { running = false; }
    }, 5);`;
    expect(rules(text)).toEqual([]);
  });

  it('.catch 나 둘째 인자로 거부를 받는 호출', () => {
    const defs = { 'b.ts': 'export async function flush() { await write(); }' };
    expect(rules('void flush().catch(log);\nflush().then(ok, log);\nvoid flush().catch(log).finally(done);', defs)).toEqual([]);
  });

  it('await 한 호출과 안에서 거부를 다 받는 함수', () => {
    const defs = { 'b.ts': 'export async function flush() { await write(); }\nexport async function safe() { try { await write(); } catch { log(); } }' };
    expect(rules('async function f() { await flush(); }\nvoid safe();', defs)).toEqual([]);
  });

  it('이름이 같은 동기 함수가 있어 어느 쪽인지 모르는 호출', () => {
    expect(rules('flush();', { 'b.ts': 'async function flush() { await write(); }', 'c.ts': 'function flush() { return 1; }' })).toEqual([]);
  });

  it('안쪽 함수의 await 는 바깥 콜백의 것이 아니다', () => {
    expect(rules("bus.on('x', async () => { run(async () => { await save(); }); });")).toEqual([]);
  });
});
