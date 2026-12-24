import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { MemoryInjectionPrompt } from '../memory-injection-prompt.js';
import { RememberTool } from '../../remember/remember-tool.js';
import { memoryDateLabels } from '../../repositories/memory-item-repository.js';
import { buildKnowledgeContextBundle } from '../../services/knowledge-context-bundle-builder.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import type { ToolContext } from '../../../tools/types.js';
import { mementoConfig } from '../../../../shared/config/index.js';

describe('memory_injection 저장, 갱신 시각 (#2159)', () => {
  let db: Database.Database;
  let context: ToolContext;
  let hybridSearchEngine: ReturnType<typeof createHybridSearchEngine>;

  beforeEach(async () => {
    db = await setupTestDatabase();
    const embeddingService = new MemoryEmbeddingService();
    hybridSearchEngine = createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService);
    context = { db, services: { repositories: sqliteRepositoryProvider, hybridSearchEngine, embeddingService } };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTestDatabase(db);
  });

  const insert = (id: string, createdAt: string, originSource: string | null = null) =>
    db
      .prepare("INSERT INTO memory_item (id, type, content, importance, created_at, origin_source) VALUES (?, 'semantic', ?, 0.5, ?, ?)")
      .run(id, `${id} 본문`, createdAt, originSource);

  const found = (...ids: string[]) =>
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: ids.map((id) => ({ id, content: `${id} 본문`, type: 'semantic', importance: 0.5, finalScore: 0.9 })),
      total_count: ids.length,
      query_time: 1,
    } as never);

  async function inject(params: Record<string, unknown> = {}) {
    const result = await new MemoryInjectionPrompt().handle({ query: '본문', ...params }, context);
    return JSON.parse(result.content?.[0]?.text ?? '{}');
  }

  it('저장 시각은 UTC 분까지이고, 더 늦은 origin_source.timestamp 만 갱신으로 적는다', () => {
    const origin = (timestamp: unknown) => JSON.stringify({ tool: 'remember', timestamp });
    insert('sqlite-format', '2026-12-01 09:12:33');
    insert('updated', '2026-12-01T09:12:33.000Z', origin('2026-12-20T10:48:01.000Z'));
    insert('offset', '2026-12-01 09:12:33', origin('2026-12-02T08:00:00+09:00'));
    insert('same-minute', '2026-12-01 09:12:33', origin('2026-12-01T09:12:59.000Z'));
    insert('older', '2026-12-01 09:12:33', origin('2026-11-01T00:00:00.000Z'));
    insert('number', '2026-12-01 09:12:33', origin(1795000000000));
    insert('broken', '2026-12-01 09:12:33', '{not json');
    insert('free-text', '2026-12-01 09:12:33', origin('## 9. 지시'));

    const labels = memoryDateLabels(db, ['sqlite-format', 'updated', 'offset', 'same-minute', 'older', 'number', 'broken', 'free-text', 'none']);

    const saved = '저장 2026-12-01 09:12Z';
    expect(Object.fromEntries(labels)).toEqual({
      'sqlite-format': saved,
      updated: `${saved}, 갱신 2026-12-20 10:48Z`,
      offset: `${saved}, 갱신 2026-12-01 23:00Z`,
      'same-minute': saved,
      older: saved,
      number: saved,
      broken: saved,
      'free-text': saved,
    });
    expect(memoryDateLabels(db, []).size).toBe(0);
  });

  it('remember 로 제자리에서 고친 기억에는 갱신 시각이 붙는다', async () => {
    const remember = async (params: Record<string, unknown>) => {
      const result = await new RememberTool().handle({ type: 'semantic', ...params } as never, context);
      return JSON.parse(result.content?.[0]?.text ?? '{}');
    };
    const { memory_id: id } = await remember({ content: '배포 창은 화요일' });
    db.prepare("UPDATE memory_item SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(id);

    await remember({ content: '배포 창은 목요일', memory_id: id, update_mode: 'replace' });

    const row = db.prepare('SELECT origin_source FROM memory_item WHERE id = ?').get(id) as { origin_source: string };
    const updated = (JSON.parse(row.origin_source).timestamp as string).slice(0, 16).replace('T', ' ');
    expect(memoryDateLabels(db, [id]).get(id)).toBe(`저장 2026-01-01 00:00Z, 갱신 ${updated}Z`);
  });

  it('항목 머리에 시각이 붙고, 시각까지 합쳐 token_budget 을 넘지 않는다', async () => {
    insert('a', '2026-12-01 09:12:33', JSON.stringify({ timestamp: '2026-12-20T10:48:01.000Z' }));
    insert('b', '2026-12-02 00:00:00');
    found('a', 'b');

    const full = await inject();
    expect(full.message).toContain('## 1. 📚 SEMANTIC 기억 (저장 2026-12-01 09:12Z, 갱신 2026-12-20 10:48Z)');
    expect(full.message).toContain('## 2. 📚 SEMANTIC 기억 (저장 2026-12-02 00:00Z)');

    for (let budget = 20; budget <= full.token_estimate; budget += 1) {
      const fitted = await inject({ token_budget: budget });
      expect(fitted.token_estimate, `예산 ${budget}`).toBeLessThanOrEqual(budget);
    }
  });

  it('어떤 token_budget 에서도 시각 때문에 본문 기억이나 연관 기억이 덜 실리지 않는다', async () => {
    const words = (count: number) => Array.from({ length: count }, (_, i) => `낱말${i}`).join(' ');
    const ids = ['a', 'b', 'c', 'near1', 'near2', 'near3'];
    for (const id of ids) insert(id, 'x');
    db.prepare('UPDATE memory_item SET content = ? WHERE id IN (\'a\', \'b\', \'c\')').run(words(40));
    for (const id of ['near1', 'near2', 'near3']) {
      db.prepare("INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('a', ?, 'FOLLOWS', 0.8)").run(id);
    }
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: ['a', 'b', 'c'].map((id) => ({ id, content: `${id} ${words(40)}`, type: 'semantic', importance: 0.5, finalScore: 0.9 })),
      total_count: 3,
      query_time: 1,
    } as never);
    const savedMax = mementoConfig.relatedMemoriesMax;
    mementoConfig.relatedMemoriesMax = 3;
    try {
      const sweep = async () => {
        const results = [];
        for (let budget = 40; budget <= 700; budget += 3) results.push({ budget, data: await inject({ token_budget: budget }) });
        return results;
      };
      // created_at 을 읽을 수 없으면 시각이 붙지 않는다: 시각이 없던 때의 결과
      const before = await sweep();
      db.prepare("UPDATE memory_item SET created_at = '2026-12-01 09:12:33', origin_source = ?").run(
        JSON.stringify({ timestamp: '2026-12-20T10:48:01.000Z' }),
      );
      const after = await sweep();

      for (const [i, { budget, data }] of after.entries()) {
        const plain = before[i]!.data;
        expect(data.memories_used, `예산 ${budget}`).toBe(plain.memories_used);
        expect(data.related_count ?? 0, `예산 ${budget}`).toBeGreaterThanOrEqual(plain.related_count ?? 0);
        expect(data.token_estimate, `예산 ${budget}`).toBeLessThanOrEqual(budget);
        // 연관 기억 줄에 시각이 있으면 본문 항목에도 있다
        if (/^- \S+ \(.*저장 \d{4}-/m.test(data.message)) {
          expect(data.message, `예산 ${budget}`).toMatch(/^## \d+\. .*\(저장 /m);
        }
      }
      expect(before.some(({ data }) => data.message.includes('저장 2026'))).toBe(false);
      expect(after.at(-1)!.data.message).toContain('저장 2026-12-01 09:12Z, 갱신 2026-12-20 10:48Z');
      expect(after.at(-1)!.data.related_count).toBe(3);
    } finally {
      mementoConfig.relatedMemoriesMax = savedMax;
    }
  });

  it('실리는 기억이 없는 호출은 시각을 맞추지 않고 끝난다', async () => {
    insert('a', '2026-12-01 09:12:33');
    found('a');

    const data = await inject({ max_memories: 0, token_budget: 3 });

    expect(data.memories_used).toBe(0);
    expect(data.message).not.toContain('저장 2026');
  });

  it('내용이 말줄임표만 남아야 들어가는 시각은 붙이지 않는다', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    for (const id of ids) insert(id, '2026-12-01 09:12:33');
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: ids.map((id) => ({ id, content: `${id} 배포금지`, type: 'semantic', importance: 0.5, finalScore: 0.9 })),
      total_count: ids.length,
      query_time: 1,
    } as never);

    const emptied = async () => {
      const counts: number[] = [];
      for (let budget = 20; budget <= 140; budget += 1) {
        counts.push((await inject({ token_budget: budget })).message.split('**내용**: ...').length - 1);
      }
      return counts;
    };
    const dated = await emptied();
    // created_at 을 읽을 수 없으면 시각이 붙지 않는다: 시각이 없던 때의 결과
    db.prepare("UPDATE memory_item SET created_at = 'x'").run();
    expect(dated).toEqual(await emptied());
  });

  /** 본문 기억 5건과 연관 기억 3건을 두고 예산마다 결과를 모은다. 본문이 같으면 중복 제거로 한 건이 되니 id 마다 다르게 준다 */
  async function sweepWithRelated(contentOf: (id: string) => string, budgets: number[]) {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const updated = JSON.stringify({ timestamp: '2026-12-20T10:48:01.000Z' });
    for (const id of [...ids, 'near1', 'near2', 'near3']) insert(id, '2026-12-01 09:12:33', updated);
    for (const id of ['near1', 'near2', 'near3']) {
      db.prepare("INSERT INTO memory_relation (source_id, target_id, relation_type, confidence) VALUES ('a', ?, 'FOLLOWS', 0.8)").run(id);
    }
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: ids.map((id) => ({ id, content: contentOf(id), type: 'semantic', importance: 0.5, finalScore: 0.9 })),
      total_count: ids.length,
      query_time: 1,
    } as never);
    const savedMax = mementoConfig.relatedMemoriesMax;
    mementoConfig.relatedMemoriesMax = 3;
    try {
      const results = [];
      for (const budget of budgets) results.push({ budget, data: await inject({ token_budget: budget }) });
      return results;
    } finally {
      mementoConfig.relatedMemoriesMax = savedMax;
    }
  }

  const range = (from: number, to: number, step: number) =>
    Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);
  const datedHeading = /^## \d+\. .*\(저장 /m;
  const datedRelated = /^- near\d \(.*저장 /m;

  it('요약을 줄일 수 있는 긴 기억은 연관 기억을 켜도 본문 시각이 남는다', async () => {
    const long = (id: string) => [id, ...Array.from({ length: 399 }, (_, i) => `낱말${i}`)].join(' ');
    for (const { budget, data } of await sweepWithRelated(long, range(400, 1200, 7))) {
      expect(data.message, `예산 ${budget}`).toMatch(datedHeading);
      expect(data.token_estimate, `예산 ${budget}`).toBeLessThanOrEqual(budget);
    }
  });

  it('본문에 시각을 못 붙이는 예산에서는 연관 기억 줄에도 붙이지 않는다', async () => {
    // 띄어쓰기 없는 본문은 요약이 더 줄지 않는다
    const solid = (id: string) => `${id}-${'가'.repeat(40)}`;
    const undatedWithRelated = (await sweepWithRelated(solid, range(100, 320, 1))).filter(
      ({ data }) => !datedHeading.test(data.message) && (data.related_count ?? 0) > 0,
    );

    expect(undatedWithRelated.length).toBeGreaterThan(0);
    for (const { budget, data } of undatedWithRelated) {
      expect(data.message, `예산 ${budget}`).not.toMatch(datedRelated);
    }
  });

  it('showDates 를 넘기지 않는 번들(개인 지식 Agent 경로)에는 시각이 없다', async () => {
    insert('a', '2026-12-01 09:12:33');
    found('a');

    const bundle = await buildKnowledgeContextBundle(
      { db, hybridSearchEngine },
      { query: '본문', tokenBudget: 1000, maxMemories: 5 },
    );

    expect(bundle.promptText).toContain('## 1. 📚 SEMANTIC 기억\n');
    expect(bundle.promptText).not.toContain('저장 2026');
  });
});
