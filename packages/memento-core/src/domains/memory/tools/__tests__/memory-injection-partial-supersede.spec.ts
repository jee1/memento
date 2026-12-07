import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { MemoryInjectionPrompt } from '../memory-injection-prompt.js';
import { setupTestDatabase, cleanupTestDatabase } from '../../../../test/helpers/test-database.js';
import { createHybridSearchEngine } from '../../../search/algorithms/hybrid-search-engine.js';
import { MemoryEmbeddingService } from '../../../embedding/services/memory-embedding-service.js';
import { sqliteRepositoryProvider } from '../../../../infrastructure/database/factories/sqlite-repository-provider.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import type { ToolContext } from '../../../tools/types.js';
import { createPartialNotesProvider, partialSupersedeLines } from '../../supersede/supersede-partial-notes.js';

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const OLD_TEXT = '회의실은 3층에 있다. 프로젝터는 2대다.';
const NEW_TEXT = '회의실을 4층으로 옮겼다.';

describe('memory_injection 부분 대체 표시 (#1943)', () => {
  let db: Database.Database;
  let context: ToolContext;
  const tool = new MemoryInjectionPrompt();
  let savedMax: number;

  beforeEach(async () => {
    savedMax = mementoConfig.relatedMemoriesMax;
    mementoConfig.relatedMemoriesMax = 0;
    db = await setupTestDatabase();
    const embeddingService = new MemoryEmbeddingService();
    const hybridSearchEngine = createHybridSearchEngine(sqliteRepositoryProvider, undefined, embeddingService);
    context = { db, services: { repositories: sqliteRepositoryProvider, hybridSearchEngine, embeddingService } };
    const insert = db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES (?, 'semantic', ?, 0.5, ?)");
    insert.run('old', OLD_TEXT, '2026-11-01T00:00:00.000Z');
    insert.run('new', NEW_TEXT, '2026-11-02T00:00:00.000Z');
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict, rationale,
         evidence_quote, old_evidence_quote, old_content_sha256, new_content_sha256, provider, model, prompt_version,
         input_hash, llm_logical_request_id, created_at
       ) VALUES ('c1', 'old', 'new', NULL, NULL, 'private', 'semantic', 'partial', '층만 바뀜',
                 '회의실을 4층으로 옮겼다', '회의실은 3층에 있다', ?, ?, 'anthropic', 'm', 'v3', 'h1', NULL, ?)`,
    ).run(sha256(OLD_TEXT), sha256(NEW_TEXT), new Date().toISOString());
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: [{ id: 'old', content: OLD_TEXT, type: 'semantic', importance: 0.5, created_at: '2026-11-01T00:00:00.000Z', finalScore: 0.9 }],
      total_count: 1,
      query_time: 1,
    } as never);
  });

  afterEach(async () => {
    mementoConfig.relatedMemoriesMax = savedMax;
    vi.restoreAllMocks();
    await cleanupTestDatabase(db);
  });

  async function inject(params: Record<string, unknown> = {}) {
    const result = await tool.handle({ query: '회의실', ...params }, context);
    return JSON.parse(result.content?.[0]?.text ?? '{}');
  }

  it('주입된 옛 기억의 번호로 「일부 값이 바뀜: 새 기억 id」 한 줄을 서버 표시 경계 안, 저장 자료 경계 밖에 붙이고 토큰 추정에 넣는다', async () => {
    const data = await inject();

    const body: string = data.message;
    const line = '1번 기억은 일부 값이 바뀜: new';
    const serverOpen = body.search(/<memento-server-[0-9a-f]{16}>/);
    const serverClose = body.search(/<\/memento-server-[0-9a-f]{16}>/);
    expect(body.indexOf(line)).toBeGreaterThan(serverOpen);
    expect(body.indexOf(line)).toBeLessThan(serverClose);
    expect(body.indexOf(line)).toBeGreaterThan(body.search(/<\/memento-material-/));
    expect(body).toContain(`\n\n아래 memento-server 표시 사이의 줄은 서버가 확인한 표시입니다.`);
    expect(body).not.toContain('## 일부 값이 바뀐 기억');
    expect(data.partially_superseded_count).toBe(1);
    expect(data.token_estimate).toBeGreaterThanOrEqual(Math.ceil(line.length / 4));
  });

  it('표시할 판정이 없으면 절도 칸도 없다', async () => {
    db.prepare("UPDATE memory_supersede_candidate SET verdict = 'compatible'").run();

    const data = await inject();

    expect(data.message).not.toContain('일부 값이 바뀐 기억');
    expect(data).not.toHaveProperty('partially_superseded_count');
  });

  it('표시가 없으면 항목 머리 몫은 요약을 줄여 맞추고 항목을 빼지 않는다', async () => {
    db.prepare("UPDATE memory_supersede_candidate SET verdict = 'compatible'").run();
    const long = (n: number) => `긴 기억 ${n}. ` + '회의 내용과 결정 사항을 자세히 적은 기록이다. '.repeat(40);
    const ids = [1, 2, 3, 4, 5].map((n) => `m${n}`);
    ids.forEach((id, i) =>
      db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES (?, 'semantic', ?, 0.5, ?)")
        .run(id, long(i + 1), '2026-11-05T00:00:00.000Z'),
    );
    vi.spyOn(context.services.hybridSearchEngine!, 'search').mockResolvedValue({
      items: ids.map((id, i) => ({ id, content: long(i + 1), type: 'semantic', importance: 0.5, created_at: '2026-11-05T00:00:00.000Z', finalScore: 0.9 - i * 0.05 })),
      total_count: 5,
      query_time: 1,
    } as never);

    const data = await inject({ token_budget: 1000, max_memories: 5 });

    expect(data.memories_used).toBe(5);
    expect(data.token_estimate).toBeLessThanOrEqual(1000);
    expect(data.message).not.toContain('memento-server');
  });

  it('예산이 너무 작아 한 건도 못 실으면 검색 결과 없음과 다른 문구로 알리고 토큰 추정은 0 이다', async () => {
    const data = await inject({ token_budget: 3, max_memories: 2 });

    expect(data.memories_used).toBe(0);
    expect(data.message).toContain('토큰 예산이 모자라 기억을 싣지 못했습니다.');
    expect(data.token_estimate).toBe(0);
  });

  it('조회기는 처음 받은 id 밖의 id 도 나중에 읽어 표시를 놓치지 않고, 같은 id 는 다시 읽지 않는다', () => {
    const errors: unknown[] = [];
    const provider = createPartialNotesProvider(db, (error) => errors.push(error));
    const prepare = vi.spyOn(db, 'prepare');

    expect(provider(['filler-x']).get('old')).toBeUndefined();
    expect(provider(['filler-x', 'old']).get('old')).toEqual([{ memory_id: 'new', note: '일부 값이 new 로 바뀜' }]);
    const reads = prepare.mock.calls.length;
    provider(['old', 'filler-x']);
    expect(prepare.mock.calls.length).toBe(reads);
    expect(errors).toEqual([]);
  });

  it('작은 예산에서 같은 항목들로 요약을 줄여 맞추고 넘친 몫보다 많이 빼지 않는다', async () => {
    db.prepare("UPDATE memory_supersede_candidate SET verdict = 'compatible'").run();
    const long = (n: number) => `기록 ${n}. ` + '회의 내용과 결정 사항을 자세히 적은 기록이다. '.repeat(30);
    const ids = ['p1', 'p2', 'p3'];
    ids.forEach((id, i) =>
      db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES (?, 'semantic', ?, 0.5, ?)")
        .run(id, long(i + 1), '2026-11-05T00:00:00.000Z'),
    );
    vi.spyOn(context.services.hybridSearchEngine!, 'search').mockResolvedValue({
      items: ids.map((id, i) => ({ id, content: long(i + 1), type: 'semantic', importance: 0.5, created_at: '2026-11-05T00:00:00.000Z', finalScore: 0.9 - i * 0.05 })),
      total_count: 3,
      query_time: 1,
    } as never);

    const data = await inject({ token_budget: 200, max_memories: 3 });

    expect(data.memories_used).toBe(3);
    expect(data.token_estimate).toBeLessThanOrEqual(200);
  });

  it('표시 줄을 늘 다 싣고, 가리키는 항목이 없으면 줄도 없다', () => {
    const notes = new Map([
      ['a', [{ memory_id: 'n1', note: '' }]],
      ['b', [{ memory_id: 'n2', note: '' }]],
    ]);
    expect(partialSupersedeLines(['a', 'b'], notes)).toEqual(['1번 기억은 일부 값이 바뀜: n1', '2번 기억은 일부 값이 바뀜: n2']);
    expect(partialSupersedeLines(['b'], notes)).toEqual(['1번 기억은 일부 값이 바뀜: n2']);
    expect(partialSupersedeLines(['c'], notes)).toEqual([]);
  });

  it.each([
    ['옛 기억이 1위', ['old', 'filler']],
    ['옛 기억이 2위', ['filler', 'old']],
  ])('예산이 빠듯하면 본문 항목을 빼서 token_estimate 가 token_budget 이하이고 표시 번호가 옛 기억을 가리킨다 (%s)', async (_name, order) => {
    const FILLER = 'F 프로젝트 회의 기록. '.repeat(30);
    db.prepare("INSERT INTO memory_item (id, type, content, importance, created_at) VALUES ('filler', 'semantic', ?, 0.5, ?)")
      .run(FILLER, '2026-11-03T00:00:00.000Z');
    const contents: Record<string, string> = { old: OLD_TEXT, filler: FILLER };
    vi.spyOn(context.services.hybridSearchEngine!, 'search').mockResolvedValue({
      items: order.map((id, index) => ({
        id, content: contents[id], type: 'semantic', importance: 0.5, created_at: '2026-11-01T00:00:00.000Z', finalScore: 0.9 - index * 0.1,
      })),
      total_count: 2,
      query_time: 1,
    } as never);

    let sawDroppedOld = false;
    let sawKeptOldWithLine = false;
    for (let budget = 20; budget <= 400; budget += 5) {
      const data = await inject({ token_budget: budget, max_memories: 2 });
      expect(data.token_estimate, `budget ${budget}`).toBeLessThanOrEqual(budget);
      const body: string = data.message;
      const material = body.slice(0, body.search(/<\/memento-material-/));
      const items = material.split(/\n(?=## \d+\. )/).filter((part) => /^## \d+\. /.test(part));
      // 요약이 줄어도 첫머리는 남는다. 옛 기억은 「회의실」, 채움 기억은 「F」로 시작한다.
      const oldIndex = items.findIndex((part) => part.includes('**내용**: 회의'));
      const marks = [...body.matchAll(/^(\d+)번 기억은 일부 값이 바뀜: new$/gm)].map((m) => Number(m[1]));
      if (oldIndex < 0) {
        expect(marks, `budget ${budget}`).toEqual([]);
        if (data.memories_used > 0) sawDroppedOld = true;
      } else {
        expect(marks, `budget ${budget}`).toEqual([oldIndex + 1]);
        expect(data.partially_superseded_count).toBe(1);
        sawKeptOldWithLine = true;
      }
    }
    expect(sawKeptOldWithLine).toBe(true);
    if (order[0] === 'filler') expect(sawDroppedOld).toBe(true);
  });
});
