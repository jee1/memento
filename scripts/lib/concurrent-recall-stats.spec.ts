import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWorkload, generateMemories, generateQueries } from './concurrent-recall-corpus.js';
import {
  assertSafePort,
  assertTempDbPath,
  classifyRecallResponse,
  nearestRank,
  overlapCounts,
  rotatedOrder,
  summarize,
} from './concurrent-recall-stats.js';

describe('동시 recall 측정 계산', () => {
  it('nearest-rank 백분위를 구하고 입력을 바꾸지 않는다', () => {
    const values = [5, 1, 4, 2, 3];
    expect(nearestRank(values, 50)).toBe(3);
    expect(nearestRank(values, 95)).toBe(5);
    expect(values).toEqual([5, 1, 4, 2, 3]);
  });

  it('같은 질문이 실제로 겹친 요청만 센다', () => {
    expect(
      overlapCounts([
        { query: 'a', startMs: 0, endMs: 10 },
        { query: 'a', startMs: 5, endMs: 15 },
        { query: 'a', startMs: 15, endMs: 20 },
        { query: 'b', startMs: 0, endMs: 20 },
      ]),
    ).toEqual([1, 1, 0, 0]);
  });

  it('실패의 시간은 백분위에 넣고 처리량에서는 뺀다', () => {
    const summary = summarize(
      [
        { query: 'a', startMs: 0, endMs: 10 },
        { query: 'b', startMs: 0, endMs: 900, failure: 'timeout' },
      ],
      1000,
    );
    expect(summary).toMatchObject({ failures: 1, failureKinds: { timeout: 1 }, p95Ms: 900, perSecond: 1 });
  });

  it('결과가 있는 recall 만 성공으로 센다', () => {
    const tool = (payload: unknown, isError?: boolean) =>
      JSON.stringify({ result: { isError, content: [{ text: JSON.stringify(payload) }] } });
    expect(classifyRecallResponse(200, tool({ items: [{}] }))).toBeUndefined();
    expect(classifyRecallResponse(200, tool({ items: [] }))).toBe('empty');
    expect(classifyRecallResponse(200, tool({ error: 'x' }))).toBe('tool_error');
    expect(classifyRecallResponse(200, tool({ items: [{}] }, true))).toBe('tool_error');
    expect(classifyRecallResponse(200, JSON.stringify({ error: { code: -32603 } }))).toBe('rpc_error');
    expect(classifyRecallResponse(200, 'not json')).toBe('rpc_error');
    expect(classifyRecallResponse(429, '')).toBe('http');
  });

  it('회차마다 단계 차례가 다르고 빠지는 단계가 없다', () => {
    const orders = [0, 1, 2].map((round) => rotatedOrder([1, 4, 8, 16], round));
    expect(new Set(orders.map(String)).size).toBe(3);
    for (const order of orders) expect([...order].sort((a, b) => a - b)).toEqual([1, 4, 8, 16]);
  });
});

describe('동시 recall 측정의 안전 검사', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'crb-spec-'));
    symlinkSync(homedir(), join(dir, 'out'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('운영 포트 9001 을 거절한다', () => {
    expect(() => assertSafePort(9001)).toThrow('9001');
    expect(() => assertSafePort(0)).toThrow();
    expect(() => assertSafePort(39001)).not.toThrow();
  });

  it('운영 DB 경로와 임시 폴더 밖 경로를 거절한다', () => {
    expect(() => assertTempDbPath(join(homedir(), '.memento', 'memory.db'), homedir())).toThrow();
    expect(() => assertTempDbPath(join(homedir(), '.memento', 'data', 'memory.db'), homedir())).toThrow();
    expect(() => assertTempDbPath('memory.db', homedir())).toThrow();
    expect(() => assertTempDbPath(join(dir, 'out', '.memento', 'memory.db'), homedir())).toThrow();
    // 홈이 임시 폴더 안이어도 그 .memento 는 거절한다
    expect(() => assertTempDbPath(join(dir, '.memento', 'memory.db'), dir)).toThrow();
    expect(assertTempDbPath(join(dir, 'seed.db'), homedir())).toMatch(/seed\.db$/);
  });
});

describe('지어낸 기억', () => {
  it('seed 가 같으면 같고 평균 440자 근처의 서로 다른 글이다', () => {
    const memories = generateMemories(2000, 1);
    expect(generateMemories(2000, 1)).toEqual(memories);
    const mean = memories.reduce((sum, m) => sum + m.content.length, 0) / memories.length;
    expect(mean).toBeGreaterThan(420);
    expect(mean).toBeLessThan(460);
    expect(new Set(memories.map((m) => m.content)).size).toBe(2000);
  });

  it('질문은 서로 다르고 부하는 질문을 고르게 되풀이한다', () => {
    const queries = generateQueries(16, 1);
    expect(new Set(queries).size).toBe(16);
    const workload = buildWorkload(queries, 128, 1);
    expect(queries.map((q) => workload.filter((w) => w === q).length)).toEqual(Array(16).fill(8));
  });
});
