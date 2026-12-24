/**
 * 첨부에서 나온 글이 밖의 모델로 나가지 않는다 (#1937). 길마다 밖으로 나간 요청 전체를 받아 표식을 찾는다.
 * 표식은 첨부 글의 앞, 가운데, 뒤에 하나씩 둔다. 같은 요청에 보통 기억의 표식이 있는지도 함께 봐서, 호출이 없어서 통과하는 일을 막는다.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wireSettingRuntimeReapply, unwireSettingRuntimeReapply } from '../bootstrap/setting-runtime-apply-wiring.js';
import { AgentMemoryPromotionService } from '../domains/agent-integration/services/agent-memory-promotion-service.js';
import { AgentSessionSummaryService } from '../domains/agent-integration/services/agent-session-summary-service.js';
import type { PersistedAgentEventInput } from '../domains/agent-integration/types.js';
import { createClusterJudge } from '../domains/consolidation/services/cluster-judge.js';
import { SleepConsolidationService } from '../domains/consolidation/services/sleep-consolidation-service.js';
import { SummarizationService } from '../domains/consolidation/services/summarization-service.js';
import { MemoryEmbeddingService } from '../domains/embedding/services/memory-embedding-service.js';
import { writeDescriptionResult } from '../domains/memory/attachment/attachment-description-result.js';
import { type DescriptionJobRow, insertDescriptionJob } from '../domains/memory/attachment/attachment-description-job.js';
import { buildKnowledgeContextBundle } from '../domains/memory/services/knowledge-context-bundle-builder.js';
import { OllamaChatLlmAdapter } from '../domains/personal-agent/adapters/ollama-chat-llm-adapter.js';
import { ToolContextKnowledgeContextAdapter } from '../domains/personal-agent/adapters/tool-context-knowledge-context-adapter.js';
import type { ILLMPort } from '../domains/personal-agent/ports/llm-port.js';
import type { IPersistencePort } from '../domains/personal-agent/ports/persistence-port.js';
import { PersonalKnowledgeAgentService } from '../domains/personal-agent/services/personal-knowledge-agent-service.js';
import { LlmProceduralExtractor } from '../domains/memory/procedural/procedural-llm-extractor.js';
import { rollbackToVersion } from '../domains/memory/procedural/procedural-rollback-service.js';
import { RememberTool } from '../domains/memory/remember/remember-tool.js';
import { runRelationExtraction } from '../domains/memory/remember/remember-tool-augmentation.js';
import { SupersedeCandidateService } from '../domains/memory/supersede/supersede-candidate-service.js';
import { RelationExtractor } from '../domains/relation/services/relation-extractor.js';
import type { HybridSearchEngine } from '../domains/search/algorithms/hybrid-search-engine.js';
import type { IRelevanceGatePort } from '../domains/search/ports/relevance-gate-port.js';
import { HybridSearchFactory } from '../domains/search/factories/hybrid-search.factory.js';
import { applyStoredSettingOverrides, setRuntimeSettingOverride } from '../domains/settings/setting-override-service.js';
import { sqliteRepositoryProvider } from '../infrastructure/database/factories/sqlite-repository-provider.js';
import { initializeDatabase } from '../infrastructure/database/sqlite/init.js';
import { AgentIntegrationPromotionStore } from '../infrastructure/database/repositories/agent-integration-promotion-store.js';
import { SqliteAgentIntegrationRepository } from '../infrastructure/database/repositories/sqlite-agent-integration-repository.js';
import { createRelationGraph } from '../infrastructure/relation-graph-factory.js';
import { LOCAL_EMBEDDING_MODEL } from '../shared/config/embedding-models.js';
import { mementoConfig } from '../shared/config/index.js';
import type { ChatLlmPort, ChatLlmRequest } from '../shared/services/chat-llm/chat-llm-port.js';
import type { FailureEvent } from '../shared/types/failure-event.js';
import type { MemoryItem } from '../shared/types/memory.types.js';
import { outboundFilter } from '../shared/utils/attachment-egress.js';
import type { ToolContext } from '../tools/types.js';
import { encodeFloat32Embedding } from '../shared/utils/embedding-serialization.js';

const MARKS = ['표식앞ZQA', '표식중ZQB', '표식뒤ZQC'] as const;
const PLAIN = '보통표식ZQP';
const SHA = 'a'.repeat(64);
const FILLER = '파란 주전자가 탁자 위에 놓였다. '.repeat(30);
const ATTACHMENT_TEXT = `${MARKS[0]} ${FILLER}${MARKS[1]} ${FILLER}${MARKS[2]}`;
const PENDING = '그림 설명: 쓰는 중';

/** 첨부에서 글이 나오는 네 갈래. 본문 모양과 표시의 종류만 다르다 */
const KINDS = {
  '그림 설명': { kind: 'image', label: '그림', head: '그림 설명(모델이 씀, 장소와 제품 이름은 틀리기도 함, fake#1):' },
  '글자 인식': { kind: 'image', label: '그림', head: '글자 인식(ocr:x):' },
  받아쓰기: { kind: 'audio', label: '소리', head: '받아쓴 글(x):' },
  'PDF 글': { kind: 'pdf', label: 'PDF', head: '글(pdf-text:x):' },
} as const;
type Kind = keyof typeof KINDS;

const blockOf = (kind: Kind, text: string = ATTACHMENT_TEXT) =>
  [`[첨부 1: ${KINDS[kind].label}, 원본은 받는 폴더에]`, KINDS[kind].head, text, `원본 sha256: ${SHA}`].join('\n');
const originOf = (kind: Kind) => ({ tool: 'remember', attachments: [{ kind: KINDS[kind].kind, sha256: SHA, path: 'a.jpg' }] });

let dir: string;
let db: Database.Database;
let sent: string[];
let savedConfig: typeof mementoConfig;
const SETTING_KEYS = ['SEARCH_REJECTION_GATE', 'LLM_PROVIDER_RELATION_EXTRACTION', 'CONSOLIDATION_JUDGE', 'CONSOLIDATION_MODE'] as const;

beforeEach(async () => {
  savedConfig = { ...mementoConfig, llmProviderOverrides: { ...mementoConfig.llmProviderOverrides } };
  for (const key of SETTING_KEYS) vi.stubEnv(key, undefined);
  dir = mkdtempSync(path.join(tmpdir(), 'attachment-egress-'));
  db = await initializeDatabase(path.join(dir, 'memory.db'));
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = String(init?.body ?? '');
    sent.push(body);
    return new Response(JSON.stringify(systemOneReply(body)), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  mementoConfig.typesafeApiKey = 'test-key';
  mementoConfig.attachmentTextEgress = false;
});

afterEach(() => {
  unwireSettingRuntimeReapply();
  Object.assign(mementoConfig, savedConfig);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 물어본 항목마다 높은 점수를 준다 */
function systemOneReply(body: string): unknown {
  const questions = (JSON.parse(body) as { questions?: Record<string, unknown> | Array<{ id: string }> }).questions ?? {};
  const ids = Array.isArray(questions) ? questions.map((q) => q.id) : Object.keys(questions);
  return { answers: Object.fromEntries(ids.map((id) => [id, { noul: 0.9 }])) };
}

function insert(id: string, content: string, opts: { origin?: unknown; daysAgo?: number; vec?: number[]; type?: string } = {}): void {
  const createdAt = new Date(Date.now() - (opts.daysAgo ?? 1) * 86_400_000).toISOString();
  db.prepare(
    `INSERT INTO memory_item (id, type, content, importance, privacy_scope, created_at, origin_source) VALUES (?, ?, ?, 0.5, 'private', ?, ?)`,
  ).run(id, opts.type ?? 'episodic', content, createdAt, JSON.stringify(opts.origin ?? { tool: 'remember' }));
  const vec = Array.from({ length: 384 }, (_, i) => opts.vec?.[i] ?? (i === 0 ? 1 : 0));
  db.prepare(
    `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions, model)
     VALUES (?, 'minilm', 'native', ?, 384, 384, ?)`,
  ).run(id, encodeFloat32Embedding(vec), LOCAL_EMBEDDING_MODEL.storedName);
}

const override = (key: string, value: string) => {
  const result = setRuntimeSettingOverride(db, { key, value, actor: 'test', reason: '시험' });
  expect(result).toMatchObject({ ok: true });
};
/** 대시보드에서 바꿔 저장한 뒤 다시 기동한 것과 같다. env 에는 값이 없다 */
const restartWith = (key: string, value: string) => {
  db.prepare(`INSERT INTO setting_override (key, value, updated_at, updated_by) VALUES (?, ?, datetime('now'), 'test')`).run(key, value);
  expect(process.env[key]).toBeUndefined();
  applyStoredSettingOverrides(db);
};

function expectOnlyPlainLeft(bodies: readonly string[] = sent): void {
  const all = bodies.join('\n');
  expect(all).toContain(PLAIN);
  expectNoAttachmentText(all);
}
function expectNoAttachmentText(all: string): void {
  for (const mark of MARKS) expect(all).not.toContain(mark);
  expect(all).not.toContain(SHA);
  expect(all).not.toContain('주전자가');
}

describe('검색 게이트', () => {
  const engineWithDb = (): HybridSearchEngine => {
    const engine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider);
    wireSettingRuntimeReapply(engine, db);
    return engine;
  };
  const search = (engine: HybridSearchEngine) => engine.search(db, { query: '회의실 주전자', limit: 10 });

  describe.each(Object.keys(KINDS) as Kind[])('%s', (kind) => {
    beforeEach(() => {
      insert('photo', blockOf(kind), { origin: originOf(kind) });
      insert('plain', `회의실 주전자 ${PLAIN}`);
    });

    it('기동 뒤에 대시보드에서 켜도 보통 기억만 보낸다', async () => {
      const engine = engineWithDb();
      await search(engine);
      expect(sent).toEqual([]);
      override('SEARCH_REJECTION_GATE', 'typesafe');

      const found = await search(engine);

      expect(sent).toHaveLength(1);
      expectOnlyPlainLeft();
      expect(found.rejection_gate).toMatchObject({ verdict: 'passed', withheld: 1 });
      expect(found.items.map((item) => item.id).sort()).toEqual(['photo', 'plain']);
    });
  });

  it('질의에 첨부 덩어리가 있으면 게이트에 묻지 않고 로컬 점수로 남긴다', async () => {
    insert('plain', `회의실 주전자 ${PLAIN}`);
    const engine = engineWithDb();
    override('SEARCH_REJECTION_GATE', 'typesafe');
    // 긴 질의는 시험용 임베딩에서 점수가 낮다. 남는 기억이 있어야 연결을 확인한다
    const ranker = (engine as unknown as { resultRanker: { combineAndSortResults: (...args: unknown[]) => Promise<object[]> } }).resultRanker;
    const original = ranker.combineAndSortResults.bind(ranker);
    vi.spyOn(ranker, 'combineAndSortResults').mockImplementation(async (...args) =>
      (await original(...args)).map((item) => ({ ...item, textScore: 0.9, vectorScore: 0.9 })));

    const found = await engine.search(db, { query: `회의실 주전자\n${blockOf('그림 설명', '회의실 주전자')}`, limit: 10 });

    expect(sent).toEqual([]);
    expect(found.rejection_gate).toMatchObject({ verdict: 'passed', withheld: 1, judge_verdict: 'not_asked' });
    expect(found.gate_item_scores).toEqual([{ id: 'plain', score: null, kept_unsent: true }]);
    expect(found.items.map((item) => item.id)).toEqual(['plain']);
  });

  it('첨부 덩어리가 든 질의로 문맥 묶음을 만들며 검색을 넓혀도 게이트에 묻지 않는다', async () => {
    insert('plain', `회의실 주전자 ${PLAIN}`);
    const engine = engineWithDb();
    override('SEARCH_REJECTION_GATE', 'typesafe');
    const search = vi.spyOn(engine, 'search');

    await buildKnowledgeContextBundle(
      { db, hybridSearchEngine: engine },
      { query: `회의실 주전자\n${blockOf('그림 설명', '회의실 주전자')}`, maxMemories: 5, outbound: outboundFilter(db) },
    );

    expect(search).toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('저장된 설정이 env 와 달라도(env 없음, DB 는 켜짐) 막는다', async () => {
    insert('photo', blockOf('그림 설명'), { origin: originOf('그림 설명') });
    insert('plain', `회의실 주전자 ${PLAIN}`);
    const engine = engineWithDb();
    restartWith('SEARCH_REJECTION_GATE', 'typesafe');
    const { createRelevanceGate } = await import('../domains/search/services/relevance-gate/create-relevance-gate.js');
    engine.setRejectionGate(createRelevanceGate());

    await search(engine);

    expectOnlyPlainLeft();
  });

  it('첨부 표시를 잃고 머리 줄만 남은 본문도 보내지 않는다', async () => {
    insert('versioned', `회의실 주전자를 고쳐 적음\n${blockOf('그림 설명')}`);
    insert('plain', `회의실 주전자 ${PLAIN}`);
    const engine = engineWithDb();
    override('SEARCH_REJECTION_GATE', 'typesafe');

    await search(engine);

    expectOnlyPlainLeft();
  });

  it('보내기를 켠 설치는 첨부 글도 나간다. 위 시험들이 실제 나가는 길을 본다는 확인이다', async () => {
    insert('photo', blockOf('그림 설명', `회의실 주전자 ${MARKS[0]}`), { origin: originOf('그림 설명') });
    const engine = engineWithDb();
    override('SEARCH_REJECTION_GATE', 'typesafe');
    mementoConfig.attachmentTextEgress = true;

    await search(engine);

    expect(sent.join('\n')).toContain(MARKS[0]);
  });

  it('「쓰는 중」일 때 고른 후보를 설명이 채워진 뒤에 판정해도 나가지 않는다', async () => {
    const job = { id: 'job1', memory_id: 'photo' } as DescriptionJobRow;
    insert('photo', `[첨부 1: 그림, 원본은 받는 폴더에]\n${PENDING}\n원본 sha256: ${SHA}\n회의실 주전자`, {
      origin: { attachments: [{ kind: 'image', sha256: SHA, path: 'a.jpg', described: 'queued', describe_job: 'job1' }] },
    });
    insertDescriptionJob(db, { id: 'job1', memoryId: 'photo', createdAt: new Date().toISOString() });
    insert('plain', `회의실 주전자 ${PLAIN}`);
    const engine = engineWithDb();
    override('SEARCH_REJECTION_GATE', 'typesafe');
    const ranker = (engine as unknown as { resultRanker: { combineAndSortResults: (...args: unknown[]) => Promise<unknown[]> } }).resultRanker;
    const original = ranker.combineAndSortResults.bind(ranker);
    vi.spyOn(ranker, 'combineAndSortResults').mockImplementation(async (...args) => {
      const ranked = await original(...args);
      expect(writeDescriptionResult(db, job, { ok: true, text: ATTACHMENT_TEXT, describer: 'fake#1' }, 'fake#1')).toBe(true);
      return ranked;
    });

    await search(engine);

    expect(db.prepare(`SELECT content FROM memory_item WHERE id = 'photo'`).pluck().get()).toContain(MARKS[1]);
    expectOnlyPlainLeft();
  });
});

describe('관계 추출', () => {
  const quiet = { logInfo: vi.fn(), logWarning: vi.fn(), logError: vi.fn() };
  const extractFor = (id: string) =>
    runRelationExtraction({ dbRef: db, savedMemoryId: id } as never, { services: { relationGraph: createRelationGraph(db) } as never }, quiet as never);

  it.each(Object.keys(KINDS) as Kind[])('새 기억을 판정할 때 옛 첨부 기억(%s)은 함께 실리지 않는다', async (kind) => {
    insert('photo', blockOf(kind), { origin: originOf(kind), daysAgo: 3 });
    insert('old', `옛 회의실 ${PLAIN}`, { daysAgo: 2 });
    insert('new', '새 회의실 이야기');
    override('LLM_PROVIDER_RELATION_EXTRACTION', 'typesafe');

    await extractFor('new');

    expectOnlyPlainLeft();
  });

  it('새 기억이 첨부 기억이면 부르지 않는다', async () => {
    insert('old', `옛 회의실 ${PLAIN}`, { daysAgo: 2 });
    insert('photo', blockOf('그림 설명'), { origin: originOf('그림 설명') });
    restartWith('LLM_PROVIDER_RELATION_EXTRACTION', 'typesafe');

    await extractFor('photo');

    expect(sent).toEqual([]);
  });

  it('extract_relations 와 스크립트가 쓰는 추출기도 모델에는 첨부 기억을 빼고 보낸다', async () => {
    insert('photo', blockOf('그림 설명'), { origin: originOf('그림 설명') });
    insert('old', `옛 회의실 ${PLAIN}`);
    insert('new', '새 회의실 이야기');
    override('LLM_PROVIDER_RELATION_EXTRACTION', 'typesafe');
    const memory = (id: string) => ({
      ...(db.prepare('SELECT id, type, content FROM memory_item WHERE id = ?').get(id) as MemoryItem),
      importance: 0.5, privacy_scope: 'private' as const, created_at: new Date().toISOString(),
    } as MemoryItem);

    await new RelationExtractor().extractRelations(memory('new'), [memory('photo'), memory('old')], { method: 'llm', outbound: outboundFilter(db) });

    expectOnlyPlainLeft();
  });
});

describe('군집 판정과 요약', () => {
  const seedCluster = () => {
    insert('e0', `회의실 군집 ${PLAIN}`);
    insert('e1', '회의실 군집 둘째');
    insert('e2', '회의실 군집 셋째');
    insert('photo', blockOf('그림 설명'), { origin: originOf('그림 설명') });
  };
  const embedding = () => {
    const service = new MemoryEmbeddingService();
    vi.spyOn(service.getUnifiedEmbeddingService(), 'getCurrentProviderName').mockReturnValue('minilm');
    vi.spyOn(service.getUnifiedEmbeddingService(), 'generateEmbedding').mockResolvedValue({
      embedding: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)), provider: 'minilm', model: LOCAL_EMBEDDING_MODEL.storedName,
    } as never);
    vi.spyOn(service, 'createAndStoreEmbedding').mockResolvedValue({} as never);
    return service;
  };

  it('판정기에는 첨부 기억이 든 쌍이 없고, 나머지는 그대로 묶인다', async () => {
    seedCluster();
    restartWith('CONSOLIDATION_JUDGE', 'typesafe');
    const service = new SleepConsolidationService(db, {
      relationGraph: createRelationGraph(db), memoryEmbeddingService: embedding(), clusterJudge: createClusterJudge('test-key', undefined),
    });

    const result = await service.run({ dryRun: true });

    expect(result).toMatchObject({ clustersFound: 1, judgeDeferredClusters: 0 });
    expectOnlyPlainLeft();
  });

  it('요약 모델과 병합 대상에도 실리지 않는다', async () => {
    seedCluster();
    // 이 규칙이 생기기 전에 첨부 글을 요약에 옮긴 시맨틱. 표시는 없고 머리 줄만 있다
    insert('merge', blockOf('그림 설명'), { origin: { tool: 'sleep-consolidation' }, type: 'semantic' });
    vi.stubEnv('CONSOLIDATION_MODE', 'summarize');
    const summarization = new SummarizationService();
    const asked: string[] = [];
    vi.spyOn(summarization, 'summarizeCluster').mockImplementation(async (input) => {
      asked.push(JSON.stringify(input));
      return { ok: true, content: '회의실 요약', method: 'llm' } as never;
    });
    vi.spyOn(summarization, 'summarizeMergeForConsolidation').mockImplementation(async (input) => {
      asked.push(JSON.stringify(input));
      return { ok: true, content: '합친 요약', method: 'llm' } as never;
    });
    restartWith('CONSOLIDATION_JUDGE', 'typesafe');
    const service = new SleepConsolidationService(db, {
      relationGraph: createRelationGraph(db), memoryEmbeddingService: embedding(), summarizationService: summarization,
      clusterJudge: createClusterJudge('test-key', undefined),
    });

    const result = await service.run();

    expect(result).toMatchObject({ semanticsCreated: 1, semanticsMerged: 0 });
    expectOnlyPlainLeft([...sent, ...asked]);
    expect(asked.join()).toContain(PLAIN);
    expect(db.prepare(`SELECT content FROM memory_item WHERE id = 'merge'`).pluck().get()).toContain(MARKS[0]);
  });

  it('군집을 지은 뒤에 첨부가 붙은 군집은 요약하지 않고 다음 실행으로 넘긴다', async () => {
    for (const id of ['a0', 'a1', 'a2']) insert(id, `첫 군집 ${id}`);
    for (const id of ['b0', 'b1', 'b2']) insert(id, `둘째 군집 ${id}`, { vec: [0, 1] });
    vi.stubEnv('CONSOLIDATION_MODE', 'summarize');
    const summarization = new SummarizationService();
    const asked: string[] = [];
    vi.spyOn(summarization, 'summarizeCluster').mockImplementation(async (input) => {
      const body = JSON.stringify(input);
      asked.push(body);
      const other = body.includes('첫 군집') ? 'b1' : 'a1';
      db.prepare('UPDATE memory_item SET content = ?, origin_source = ? WHERE id = ?')
        .run(blockOf('그림 설명'), JSON.stringify(originOf('그림 설명')), other);
      return { ok: true, content: '회의실 요약', method: 'llm' } as never;
    });
    const service = new SleepConsolidationService(db, {
      relationGraph: createRelationGraph(db), memoryEmbeddingService: embedding(), summarizationService: summarization,
    });

    expect(await service.run()).toMatchObject({ clustersFound: 2, semanticsCreated: 1, clustersSkipped: 1 });
    expect(asked).toHaveLength(1);
    expectNoAttachmentText(asked.join());
  });

  it('가장 비슷한 시맨틱이 첨부 글이면 다음으로 비슷한 보통 시맨틱과 합친다', async () => {
    seedCluster();
    const digest = (sources: string[]) => ({ tool: 'sleep-consolidation', context: { source_episodic_ids: sources } });
    // 규칙이 생기기 전에 첨부 기억을 풀어 쓴 요약. 표시도 머리 줄도 없다
    insert('from-photo', `풀어 쓴 요약 ${MARKS[1]}`, { origin: digest(['photo']), type: 'semantic' });
    insert('from-plain', '보통 요약', { origin: digest(['e0']), type: 'semantic', vec: [0.95, 0.3122499] });
    vi.stubEnv('CONSOLIDATION_MODE', 'summarize');
    const summarization = new SummarizationService();
    vi.spyOn(summarization, 'summarizeCluster').mockResolvedValue({ ok: true, content: '회의실 요약', method: 'llm' } as never);
    const merge = vi.spyOn(summarization, 'summarizeMergeForConsolidation').mockResolvedValue({ ok: true, content: '합친 요약', method: 'llm' } as never);
    const service = new SleepConsolidationService(db, {
      relationGraph: createRelationGraph(db), memoryEmbeddingService: embedding(), summarizationService: summarization,
    });

    expect(await service.run()).toMatchObject({ semanticsCreated: 0, semanticsMerged: 1 });
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ existingSemanticContent: '보통 요약' }));
  });
});

describe('대체 판정', () => {
  const port = (onCall?: () => void): ChatLlmPort & { asked: string[] } => {
    const asked: string[] = [];
    return {
      provider: 'gemini',
      asked,
      async complete(request: ChatLlmRequest) {
        asked.push(JSON.stringify(request));
        onCall?.();
        return { content: '{"verdict":"compatible","rationale":"다르다","evidence_quote":null,"old_evidence_quote":null}' };
      },
    } as ChatLlmPort & { asked: string[] };
  };
  const scan = (llm: ChatLlmPort) => new SupersedeCandidateService({ db, port: llm, model: 'm' }).scan({ runId: 'run-1' });

  it.each(Object.keys(KINDS) as Kind[])('첨부 기억(%s)은 옛 쪽으로도 새 쪽으로도 실리지 않는다', async (kind) => {
    insert('photo-old', blockOf(kind), { origin: originOf(kind), daysAgo: 20, type: 'semantic' });
    insert('old', `회의실은 3층 ${PLAIN}`, { daysAgo: 10, type: 'semantic', vec: [0.95, 0.05] });
    insert('new', '회의실을 4층으로 옮겼다', { daysAgo: 2, type: 'semantic', vec: [0.9, 0.1] });
    insert('photo-new', blockOf(kind), { origin: originOf(kind), type: 'semantic', vec: [0.92, 0.08] });
    const llm = port();

    await scan(llm);

    expect(llm.asked).toHaveLength(1);
    expectOnlyPlainLeft(llm.asked);
  });

  it('쌍을 고른 뒤 앞 판정이 도는 사이에 첨부가 붙어 글이 채워진 기억은 보내지 않는다', async () => {
    insert('o1', `회의실은 3층 ${PLAIN}`, { daysAgo: 10, type: 'semantic' });
    insert('n1', `회의실을 4층으로 ${PLAIN}`, { daysAgo: 1, type: 'semantic', vec: [0.95, 0.05] });
    insert('n2', `회의실을 5층으로 ${PLAIN}`, { daysAgo: 2, type: 'semantic', vec: [0.9, 0.1] });
    const llm = port(() => {
      const fill = db.prepare('UPDATE memory_item SET content = ?, origin_source = ? WHERE id IN (?, ?)');
      fill.run(blockOf('그림 설명'), JSON.stringify(originOf('그림 설명')), 'n1', 'n2');
    });

    const result = await scan(llm);

    expect(llm.asked).toHaveLength(1);
    expectOnlyPlainLeft(llm.asked);
    expect(result.skippedWithheld).toBeGreaterThan(0);
  });

  it('첨부 글이 옮겨진 기억이 가장 비슷해도 보통 기억의 쌍을 판정한다', async () => {
    for (const id of ['m1', 'm2', 'm3']) {
      insert(id, ATTACHMENT_TEXT, { origin: { tool: 'remember', context: { from_attachment: true } }, daysAgo: 10, type: 'semantic' });
    }
    insert('plain-old', `회의실은 3층 ${PLAIN}`, { daysAgo: 10, type: 'semantic', vec: [0.95, 0.3] });
    insert('new', '회의실을 4층으로 옮겼다', { daysAgo: 1, type: 'semantic' });
    const llm = port();

    await scan(llm);
    expect(llm.asked).toHaveLength(1);
    expectOnlyPlainLeft(llm.asked);
  });

  it('다시 판정하라고 표시한 쌍도 그 사이 첨부 기억이 됐으면 보내지 않는다', async () => {
    insert('old', `회의실은 3층 ${MARKS[0]}`, { origin: originOf('그림 설명'), daysAgo: 10, type: 'semantic' });
    insert('new', '회의실을 4층으로 옮겼다', { daysAgo: 1, type: 'semantic', vec: [0, 1] });
    const sha = (id: string) => createHash('sha256').update(db.prepare('SELECT content FROM memory_item WHERE id = ?').pluck().get(id) as string).digest('hex');
    db.prepare(
      `INSERT INTO memory_supersede_candidate (id, old_memory_id, new_memory_id, privacy_scope, memory_type, verdict, rationale,
         old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, llm_logical_request_id, created_at, rejudge_requested_at)
       VALUES ('c1', 'old', 'new', 'private', 'semantic', 'confirmed', 'r', ?, ?, 'p', 'm', 'v0', 'h', 'l', '2026-02-01', '2026-02-02')`,
    ).run(sha('old'), sha('new'));
    const llm = port();

    expect(await scan(llm)).toMatchObject({ rejudged: 0, skippedWithheld: 1 });
    expect(llm.asked).toEqual([]);
  });
});

/** 옛 행의 글이 새 행이나 고친 본문으로 옮겨지는 길. 옮긴 글에는 덩어리 줄이 없다 */
describe('첨부 글을 옮긴 행', () => {
  const PLAIN_TEXT = `회의실 주전자 ${ATTACHMENT_TEXT}`;
  const origins = {
    '첨부 표시': { origin: originOf('그림 설명'), content: blockOf('그림 설명') },
    '덩어리 줄': { origin: { tool: 'remember' }, content: blockOf('그림 설명') },
    '이어 적은 표시': { origin: { tool: 'remember', context: { from_attachment: true } }, content: PLAIN_TEXT },
  };
  const rewrite = async (type: string, update_mode: string) => {
    const result = await new RememberTool().handle(
      { type, content: PLAIN_TEXT, memory_id: 'moved', update_mode }, { db, services: {} } as unknown as ToolContext,
    );
    return (JSON.parse((result.content[0] as { text: string }).text) as { memory_id: string }).memory_id;
  };
  /** 옮긴 행을 게이트와 다음 기억의 관계 판정에 태운다 */
  const expectWithheldEverywhere = async (id: string) => {
    expect(db.prepare('SELECT content FROM memory_item WHERE id = ?').pluck().get(id)).toContain(MARKS[1]);
    insert('plain', `회의실 주전자 ${PLAIN}`);
    override('LLM_PROVIDER_RELATION_EXTRACTION', 'typesafe');
    const engine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider);
    wireSettingRuntimeReapply(engine, db);
    override('SEARCH_REJECTION_GATE', 'typesafe');
    await engine.search(db, { query: '회의실 주전자', limit: 10 });
    expectOnlyPlainLeft();
    sent.length = 0;
    insert('later', '새 회의실 이야기', { daysAgo: 0 });
    const quiet = { logInfo: vi.fn(), logWarning: vi.fn(), logError: vi.fn() };
    await runRelationExtraction({ dbRef: db, savedMemoryId: 'later' } as never, { services: { relationGraph: createRelationGraph(db) } as never }, quiet as never);
    expectOnlyPlainLeft();
  };

  describe.each(Object.entries(origins))('%s', (_name, row) => {
    it.each(['episodic', 'semantic', 'procedural'].flatMap((type) => ['replace', 'incremental', 'versioned'].map((mode) => [type, mode] as const)))(
      'remember 로 고친 %s (%s)', async (type, mode) => {
        insert('moved', row.content, { origin: row.origin, type });
        await expectWithheldEverywhere(await rewrite(type, mode));
      },
    );

    it('versioned 를 거듭해도 이어진다', async () => {
      insert('moved', row.content, { origin: row.origin });
      const once = await rewrite('episodic', 'versioned');
      db.prepare(`DELETE FROM memory_item WHERE id = 'moved'`).run();
      db.prepare(`UPDATE memory_item SET id = 'moved' WHERE id = ?`).run(once);
      await expectWithheldEverywhere(await rewrite('episodic', 'versioned'));
    });

    it('절차를 옛 판으로 되돌린 새 행', async () => {
      insert('target', PLAIN_TEXT, { origin: row === origins['덩어리 줄'] ? originOf('그림 설명') : row.origin, type: 'procedural' });
      db.prepare(`UPDATE memory_item SET version = 1, version_series_id = 'target' WHERE id = 'target'`).run();
      await expectWithheldEverywhere(rollbackToVersion(db, 'target', 'target'));
    });
  });

  it('보통 기억을 고치거나 되돌리면 그대로 보낸다', async () => {
    const plain = `회의실 주전자 ${PLAIN}`;
    insert('moved', plain, { type: 'procedural' });
    const result = await new RememberTool().handle(
      { type: 'procedural', content: plain, memory_id: 'moved', update_mode: 'versioned' }, { db, services: {} } as unknown as ToolContext,
    );
    const { memory_id } = JSON.parse((result.content[0] as { text: string }).text) as { memory_id: string };
    const ids = [memory_id, rollbackToVersion(db, memory_id, 'moved')];
    expect(outboundFilter(db)(ids.map((id) => ({ id, content: plain }))).map((m) => m.id)).toEqual(ids);
  });

  it.each([
    ['첨부 칸이 든 세션 요약', `{"attachments":[{"path":"a.jpg","description":"${MARKS[0]}"}]}`, true],
    ['보통 세션 요약', '보통 요약', false],
  ])('%s 에서 승격한 기억', async (_name, summary, withheld) => {
    insert('summary', summary, { origin: { tool: 'agent-session-summary' } });
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO agent_memory_promotion_candidate (id, session_id, summary_memory_id, category, target_type, content, confidence,
         evidence_observation_ids_json, fingerprint, status, created_at, updated_at)
       VALUES ('c1', 's1', 'summary', 'decision', 'semantic', ?, 0.9, '[]', 'f1', 'pending', '2026-02-01', '2026-02-01')`,
    ).run(PLAIN_TEXT);
    const session = { id: 's1', ownerId: null, processId: null, projectId: null } as never;
    new AgentIntegrationPromotionStore(db, () => session, (run) => run()).approve('c1', 'promoted', new Date().toISOString());

    expect(outboundFilter(db)([{ id: 'promoted', content: PLAIN_TEXT }])).toHaveLength(withheld ? 0 : 1);
    if (withheld) await expectWithheldEverywhere('promoted');
  });

  describe('도구 기록에서 만든 세션 요약과 승격한 기억', () => {
    const start: PersistedAgentEventInput = {
      contractVersion: 1, eventId: 'e0', eventType: 'SESSION_START', occurredAt: '2026-06-07T00:00:00.000Z', adapterName: 'codex',
      adapterVersion: '1.0.0', sessionId: 's1', sequenceNo: 0, scope: {}, payloadJson: '{}', payloadSha256: 'a'.repeat(64),
      redactionMetadataJson: '{}', captureStatus: 'ACCEPTED',
    };
    /** 도구 기록 순서대로 세션을 만들어 요약하고, 결정 하나를 승격한다 */
    const recordSession = (payloads: ReadonlyArray<Record<string, unknown>>, toolName = 'mcp__memento__recall', beforeApprove = (_summary: string): void => {}) => {
      const repository = new SqliteAgentIntegrationRepository(db);
      repository.createSession(start, start.occurredAt);
      payloads.forEach((payload, index) => repository.createObservation({
        ...start, id: `o${index + 1}`, eventId: `e${index + 1}`, eventType: 'TOOL_RESULT', sequenceNo: index + 1, toolName,
        outcome: 'success', payloadJson: JSON.stringify(payload), payloadSha256: String(index).repeat(64), lateArrival: false,
        receivedAt: start.occurredAt, expiresAt: null,
      }));
      repository.updateSession('s1', { status: 'COMPLETED', endedAt: start.occurredAt }, start.occurredAt);
      const summary = new AgentSessionSummaryService(repository).summarize('s1').memoryId!;
      const promotion = new AgentMemoryPromotionService(repository);
      promotion.extractCandidates('s1');
      beforeApprove(summary);
      return { summary, promoted: promotion.approveCandidate(promotion.listCandidates()[0]!.id).memoryId! };
    };
    const sendableOf = (ids: string[]) => outboundFilter(db)(ids.map((id) => ({ id, content: '' }))).map((m) => m.id);

    it('첨부를 넣은 호출이 요약에서 잘린 뒤쪽에 있어도 둘 다 보내지 않는다', async () => {
      const { summary, promoted } = recordSession([
        { output: '가'.repeat(8000) },
        { input: { attachments: [{ path: 'a.jpg', description: ATTACHMENT_TEXT }] } },
        { decision: PLAIN_TEXT },
      ]);
      expect(db.prepare('SELECT content FROM memory_item WHERE id = ?').pluck().get(summary)).not.toContain('a.jpg');
      expect(sendableOf([summary, promoted])).toEqual([]);
      await expectWithheldEverywhere(promoted);
    });

    it.each([
      ['첨부 기억', { origin: originOf('그림 설명') }],
      ['첨부 기억으로 만든 요약', { origin: { tool: 'sleep-consolidation', context: { source_episodic_ids: ['photo'] } } }],
      ['고쳐 쓴 첨부 기억', { origin: { tool: 'remember', context: { from_attachment: true } } }],
    ])('%s 을 찾아 읽은 세션은 둘 다 보내지 않는다', (_name, opts) => {
      insert('photo', blockOf('그림 설명'), { origin: originOf('그림 설명') });
      insert('mem_read', PLAIN_TEXT, opts);
      const { summary, promoted } = recordSession([
        { output: { text: JSON.stringify({ items: [{ memory_id: 'mem_read', content: PLAIN_TEXT }] }) } }, { decision: PLAIN_TEXT },
      ]);
      expect(sendableOf([summary, promoted])).toEqual([]);
    });

    it.each([
      ['번호로 가리킨 줄', '1번 기억 첨부 1 (있음, 설명 쓰는 중): "/home/me/inbox/a.jpg"'],
      ['id 로 가리킨 줄', '기억 mem_x 첨부 2: "/home/me/inbox/a.jpg"'],
      ['공백이 든 가져온 id 로 가리킨 줄', '기억 "old brief 1" 첨부 1 (있음): "/home/me/inbox/a.jpg"'],
    ])('memory_injection 결과에 첨부 위치(%s)만 있어도 둘 다 보내지 않는다', (_name, line) => {
      const { summary, promoted } = recordSession(
        [{ output: { text: JSON.stringify({ message: `저장된 자료\n${line}` }) } }, { decision: PLAIN_TEXT }], 'mcp__memento__memory_injection',
      );
      expect(sendableOf([summary, promoted])).toEqual([]);
    });

    it('도구 기록에 남지 않는 주입에서 위치를 받아 원본을 연 세션은 둘 다 보내지 않는다', () => {
      mementoConfig.attachmentInboxHostDir = '/home/me//x/../받는 "폴더"/';
      const read = (file_path: string) => [{ input: { file_path }, output: { text: PLAIN_TEXT } }, { decision: PLAIN_TEXT }];
      const sendableAfter = (file_path: string) => {
        const { summary, promoted } = recordSession(read(file_path), 'Read');
        const count = sendableOf([summary, promoted]).length;
        db.exec(`DELETE FROM agent_memory_promotion_candidate; DELETE FROM agent_observation; DELETE FROM agent_session; DELETE FROM memory_item WHERE id <> 'photo'`);
        return count;
      };
      // 첨부 기억이 없는 설치는 그 폴더의 파일을 읽어도 그대로다
      expect(sendableAfter('/home/me/받는 "폴더"/a.jpg')).toBe(2);
      insert('photo', blockOf('그림 설명'), { origin: originOf('그림 설명') });
      expect(sendableAfter('/home/me/받는 "폴더"/a.jpg')).toBe(0);
      // 확장자에 조사가 붙은 부탁, 드문 확장자, 긴 경로도 원본을 연 것이다
      for (const opened of ['a.jpg를 읽고 설명해', 'a.m4b', 'a.jfif', `${'긴이름/'.repeat(100)}a.pdf`]) {
        expect(sendableAfter(`/home/me/받는 "폴더"/${opened}`), opened).toBe(0);
      }
      expect(sendableAfter('/home/me/받는 "폴더"/ 에 영수증(receipt.pdf)을 둔다')).toBe(2);
      expect(sendableAfter('/home/me/받는 "폴더"-old/a.jpg')).toBe(2);
      expect(sendableAfter('/home/me/받는 "폴더"')).toBe(2);
      expect(sendableAfter('/home/me/받는 "폴더"/README.md')).toBe(2);
      // 결과에만 나온 경로는 파일을 연 것이 아니다
      const listed = recordSession([{ input: { command: 'ls' }, output: { text: '/home/me/받는 "폴더"/a.jpg' } }, { decision: PLAIN_TEXT }], 'Bash');
      expect(sendableOf([listed.summary, listed.promoted])).toHaveLength(2);
    });

    it('기억 도구가 아닌 도구가 읽은 첨부 덩어리가 요약에서 잘려도 둘 다 보내지 않는다', () => {
      const { summary, promoted } = recordSession(
        [{ output: '가'.repeat(8000) }, { output: { text: blockOf('그림 설명') } }, { decision: PLAIN_TEXT }], 'Read',
      );
      expect(db.prepare('SELECT content FROM memory_item WHERE id = ?').pluck().get(summary)).not.toContain('원본은 받는 폴더에');
      expect(sendableOf([summary, promoted])).toEqual([]);
    });

    it('표시 없이 저장된 옛 요약에서 승격해도 도구 기록을 보고 막는다', () => {
      const { summary, promoted } = recordSession(
        [{ output: '가'.repeat(8000) }, { input: { attachments: [{ path: 'a.jpg', description: ATTACHMENT_TEXT }] } }, { decision: PLAIN_TEXT }],
        undefined,
        (id) => db.prepare(`UPDATE memory_item SET origin_source = '{"tool":"agent-session-summary"}' WHERE id = ?`).run(id),
      );
      expect(sendableOf([summary, promoted])).toEqual([summary]);
    });

    it('보통 기억을 읽은 세션은 둘 다 그대로 보낸다', () => {
      insert('mem_read', PLAIN);
      const { summary, promoted } = recordSession([{ output: { memory_id: 'mem_read', content: PLAIN } }, { decision: PLAIN }]);
      expect(sendableOf([summary, promoted])).toEqual([summary, promoted]);
    });
  });
});

describe('개인 비서', () => {
  const NOTE = '함께적은표식ZQN';
  const UNRELATED = '무관표식ZQU';
  const REMOTE_LLM = (): ILLMPort => ({
    complete: async (messages) => {
      sent.push(JSON.stringify(messages));
      return { content: '답', metadata: { provider: 'openai' } };
    },
  });
  const OLLAMA = (): ILLMPort => new OllamaChatLlmAdapter({ baseUrl: 'http://127.0.0.1:11434', model: 'm' });
  const toolContext = (hybridSearchEngine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider)) =>
    ({ db, services: { hybridSearchEngine } }) as unknown as ToolContext;
  const ask = (llm: ILLMPort, maxMemories = 5, engine?: HybridSearchEngine) =>
    new PersonalKnowledgeAgentService({ context: new ToolContextKnowledgeContextAdapter(toolContext(engine)), llm, persistence: {} as IPersistencePort })
      .runOneTurn({ userMessage: '회의실 주전자', tokenBudget: 4000, maxMemories });
  const insertPhoto = (id = 'photo') => insert(id, `회의실 주전자 ${NOTE} ${id}\n\n${blockOf('그림 설명')}`, {
    origin: { tool: 'remember', attachments: [{ kind: 'image', sha256: SHA, path: 'a.jpg', size_bytes: 10 }] },
  });

  beforeEach(() => {
    mementoConfig.attachmentInboxHostDir = '/home/me/inbox';
    insert('plain', `회의실 주전자 ${PLAIN}`);
  });

  it.each([['원격 제공자', REMOTE_LLM], ['Ollama', OLLAMA]])('%s: 첨부 기억, 그것으로 만든 요약, 고쳐 쓴 첨부 기억은 함께 적은 글까지 가지 않는다', async (_name, llm) => {
    insertPhoto();
    insert('digest', `회의실 주전자 요약 ${NOTE}`, { origin: { tool: 'sleep-consolidation', context: { source_episodic_ids: ['photo'] } } });
    insert('edited', `회의실 주전자 고침 ${NOTE}`, { origin: { tool: 'remember', context: { from_attachment: true } } });

    const { knowledgeContext } = await ask(llm());

    expectOnlyPlainLeft();
    expect(sent.join('\n')).not.toMatch(new RegExp(`${NOTE}|사진 있음|첨부에서 나온 글|a\\.jpg`));
    expect(knowledgeContext.itemCount).toBe(1);
  });

  it('첨부 기억이 배수 상한보다 많이 앞자리를 채워도 보통 기억으로 자리를 메운다', async () => {
    for (let i = 0; i < 20; i++) insertPhoto(`photo${i}`);
    const { knowledgeContext } = await ask(REMOTE_LLM(), 1);
    expectOnlyPlainLeft();
    expect(knowledgeContext.itemCount).toBe(1);
  });

  it.each([
    ['물어볼 것이 없어도', 'not_asked', 12],
    ['하나만 물어 기각돼도', 'rejected', 9],
  ])('게이트를 켠 설치에서 첨부 기억이 앞자리를 채워 %s 보통 기억으로 자리를 메운다', async (_name, verdict, photos) => {
    db.prepare(`DELETE FROM memory_item WHERE id = 'plain'`).run();
    insert('plain', `회의실 ${PLAIN}`, { daysAgo: 300, vec: [0.6, 0.8] });
    // 게이트가 낮은 점수를 주는 보통 기억. 사진이 9장이면 10위에 든다
    insert('unrelated', `회의실 주전자 ${UNRELATED}`, { daysAgo: 200 });
    for (let i = 0; i < photos; i++) insertPhoto(`photo${i}`);
    const engine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider);
    engine.setRejectionGate({ score: async (_query, docs) => docs.map((doc) => (doc.includes(UNRELATED) ? 0.1 : 0.9)) } as IRelevanceGatePort);
    const first = await engine.search(db, { query: '회의실 주전자', limit: 10 });
    expect(first.rejection_gate).toMatchObject({ judge_verdict: verdict });

    const { knowledgeContext } = await ask(REMOTE_LLM(), 5, engine);

    expectOnlyPlainLeft();
    expect(knowledgeContext.itemCount).toBe(2);
  });

  it('게이트가 10건을 다 묻고 기각하면 첨부 기억을 뺐어도 검색을 넓히지 않는다', async () => {
    db.prepare(`DELETE FROM memory_item WHERE id = 'plain'`).run();
    for (let i = 0; i < 2; i++) insertPhoto(`photo${i}`);
    for (let i = 0; i < 20; i++) insert(`unrelated${i}`, `회의실 주전자 ${UNRELATED} ${i}`, { daysAgo: 2 });
    db.prepare(`UPDATE memory_item SET project_id = 'p'`).run();
    const engine = HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider);
    const score = vi.fn(async (_query: string, docs: readonly string[]) => docs.map(() => 0.1));
    engine.setRejectionGate({ score } as IRelevanceGatePort);
    const search = vi.spyOn(engine, 'search');

    await buildKnowledgeContextBundle(
      { db, hybridSearchEngine: engine },
      { query: '회의실 주전자', projectId: 'p', maxMemories: 5, outbound: outboundFilter(db) },
    );

    expect(search.mock.calls.map(([, query]) => query.limit)).toEqual([30]);
    expect(score.mock.calls.map(([, docs]) => docs.length)).toEqual([10]);
    expect((await search.mock.results[0]!.value).rejection_gate).toMatchObject({ judge_verdict: 'rejected', withheld: 2 });
  });

  it('보내도록 켠 설치에는 첨부 표시와 함께 적은 글이 가고, 첨부에서 읽은 글과 파일 위치는 없다', async () => {
    mementoConfig.attachmentTextEgress = true;
    insertPhoto();
    await ask(REMOTE_LLM());
    expectOnlyPlainLeft();
    expect(sent.join('\n')).toContain('사진 있음');
    expect(sent.join('\n')).toContain(NOTE);
    expect(sent.join('\n')).not.toMatch(/a\.jpg|\/home\/me\/inbox/);
  });

  it('첨부 기억이 없으면 거르지 않은 묶음과 글자까지 같다', async () => {
    insert('plain2', `회의실 주전자 둘째 ${PLAIN}`, { daysAgo: 3 });
    const request = { userMessage: '회의실 주전자', tokenBudget: 4000, maxMemories: 5 };
    const { promptText, itemCount } = await buildKnowledgeContextBundle(
      { db, hybridSearchEngine: HybridSearchFactory.createDefaultEngine(sqliteRepositoryProvider) },
      { query: request.userMessage, tokenBudget: request.tokenBudget, maxMemories: request.maxMemories },
    );
    expect(itemCount).toBe(2);
    expect((await new ToolContextKnowledgeContextAdapter(toolContext()).buildContext(request)).promptText).toBe(promptText);
  });
});

describe('절차 추출', () => {
  const event = (params: Record<string, unknown>, message = 'SQLITE_BUSY', task?: string): FailureEvent => ({
    id: 'f1', tool_name: 'remember', error_type: 'tool_error', error_message: message, error_message_hash: 'h',
    timestamp: new Date().toISOString(), context: { params }, original_task: task, priority: 1,
  });
  const extract = async (failure: FailureEvent) => {
    const completion = vi.fn(async (messages: unknown) => {
      sent.push(JSON.stringify(messages));
      return '{}';
    });
    const notes = { failure_type: 'tool_error', failure_description: failure.error_message, original_task: failure.original_task };
    await new LlmProceduralExtractor({ completion }).extract(notes, failure);
  };

  it.each([
    ['task_goal', event({ content: 'x', task_goal: blockOf('그림 설명') }, 'SQLITE_BUSY', blockOf('그림 설명'))],
    ['오류 글', event({ content: 'x' }, `failed: ${blockOf('받아쓰기')}`)],
    ['머리 줄 없이 옮긴 글을 task_goal 에 넣은 첨부 호출', event({ attachments: [{ path: 'a.jpg' }], task_goal: ATTACHMENT_TEXT }, 'SQLITE_BUSY', ATTACHMENT_TEXT)],
  ])('%s 에 든 첨부 글은 모델에 가지 않는다', async (_name, failure) => {
    await extract(failure);
    expect(sent).toEqual([]);
  });

  it('보통 실패는 그대로 간다', async () => {
    await extract(event({ content: 'x', task_goal: PLAIN }, `failed ${PLAIN}`, PLAIN));
    expectOnlyPlainLeft();
  });
});
