import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { TelemetryEventsMigration } from '../../../infrastructure/database/sqlite/migration/migrations/027-telemetry-events.js';
import { TelemetryDailyMetricsMigration } from '../../../infrastructure/database/sqlite/migration/migrations/028-telemetry-daily-metrics.js';
import { TelemetryRepository, percentile95Sorted } from './telemetry-repository.js';

async function openTelemetryDb(): Promise<Database.Database> {
  const db = new Database(':memory:');
  await new TelemetryEventsMigration().up(db);
  await new TelemetryDailyMetricsMigration().up(db);
  return db;
}

describe('percentile95Sorted', () => {
  it('빈 배열은 null', () => {
    expect(percentile95Sorted([])).toBeNull();
  });

  it('20개 1..20에서 p95는 19', () => {
    const sorted = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile95Sorted(sorted)).toBe(19);
  });
});

describe('TelemetryRepository', () => {
  let db: Database.Database;
  let repo: TelemetryRepository;

  beforeEach(async () => {
    db = await openTelemetryDb();
    repo = new TelemetryRepository(db);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  });

  it('insertEventSync는 이벤트와 일별 메트릭을 기록한다', () => {
    repo.insertEventSync({
      eventType: 'memory.search.requested',
      requestId: 'req-1',
      ownerId: 'agent-a',
      latencyMs: 100,
      outcome: 'success'
    });
    const n = db.prepare('SELECT COUNT(*) AS c FROM telemetry_events').get() as { c: number };
    expect(n.c).toBe(1);
    const m = db
      .prepare(
        `SELECT event_count, avg_latency_ms, error_count FROM telemetry_daily_metrics
         WHERE event_type = 'memory.search.requested' AND owner_id = 'agent-a'`
      )
      .get() as { event_count: number; avg_latency_ms: number; error_count: number };
    expect(m.event_count).toBe(1);
    expect(m.avg_latency_ms).toBe(100);
    expect(m.error_count).toBe(0);
  });

  it('동일 일·타입·owner에 대해 avg_latency_ms가 롤링 평균으로 갱신된다', () => {
    const day = new Date().toISOString().slice(0, 10);
    repo.insertEventSync({
      eventType: 'memory.write.completed',
      requestId: 'r1',
      ownerId: '',
      latencyMs: 10,
      outcome: 'success'
    });
    repo.insertEventSync({
      eventType: 'memory.write.completed',
      requestId: 'r2',
      ownerId: '',
      latencyMs: 30,
      outcome: 'success'
    });
    const m = db
      .prepare(
        `SELECT event_count, avg_latency_ms FROM telemetry_daily_metrics
         WHERE date = ? AND event_type = 'memory.write.completed' AND owner_id = ''`
      )
      .get(day) as { event_count: number; avg_latency_ms: number };
    expect(m.event_count).toBe(2);
    expect(m.avg_latency_ms).toBe(20);
  });

  it('deleteExpiredEvents는 retention 일보다 오래된 행만 삭제한다', () => {
    const oldIso = new Date(Date.now() - 100 * 86_400_000).toISOString();
    db.prepare(
      `INSERT INTO telemetry_events (id, event_type, request_id, owner_id, latency_ms, outcome, created_at)
       VALUES ('old1', 'memory.search.requested', 'q', NULL, NULL, 'success', ?)`
    ).run(oldIso);
    repo.insertEventSync({
      eventType: 'memory.search.requested',
      requestId: 'new',
      ownerId: null,
      outcome: 'success'
    });
    const deleted = repo.deleteExpiredEvents(90);
    expect(deleted).toBeGreaterThanOrEqual(1);
    const rest = db.prepare(`SELECT COUNT(*) AS c FROM telemetry_events`).get() as { c: number };
    expect(rest.c).toBe(1);
  });

  it('queryConsolidationQuality: pipeline_error_count는 텔레메트리 실패만 집계한다 (#1237)', () => {
    db.exec(`
      CREATE TABLE memory_item (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        importance REAL DEFAULT 0.5,
        owner_id TEXT,
        is_consolidated INTEGER,
        triple_extracted INTEGER DEFAULT 0,
        triple_extracted_status TEXT,
        triple_extraction_metadata TEXT,
        is_deleted INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          project_id TEXT,
          deleted_at TEXT
      );
    `);
    const recentIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO memory_item (id, type, content, owner_id, triple_extracted_status, triple_extracted, triple_extraction_metadata, is_deleted, created_at) VALUES ('e1', 'episodic', 'x', 'o1', 'failed', 0, ?, 0, ?)
    `).run(JSON.stringify({ last_attempt: recentIso, failureReason: 'no_triple' }), recentIso);

    repo.insertEventSync({
      eventType: 'consolidation.performed',
      requestId: 'r-pipeline',
      ownerId: 'o1',
      outcome: 'failure'
    });

    const q = repo.queryConsolidationQuality('7d', { owner_id: 'o1' });
    expect(q.pipeline_error_count).toBe(1);
  });

  it('queryConsolidationQuality는 triple_extraction_success_rate 필드를 반환하지 않는다 (#1237)', () => {
    db.exec(`
      CREATE TABLE memory_item (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        owner_id TEXT,
        is_consolidated INTEGER DEFAULT 0,
        is_deleted INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE memory_relation (source_id TEXT, target_id TEXT);
    `);

    const result = repo.queryConsolidationQuality('24h', { owner_id: 'o1' });
    expect(result).not.toHaveProperty('triple_extraction_success_rate');
    expect(repo.queryConsolidationQuality('7d', { owner_id: 'o1' })).not.toHaveProperty('triple_extraction_success_rate');
  });

  it('querySearchQuality는 owner별 ranking funnel item 수를 합산한다', () => {
    const recordFunnel = (ownerId: string, requestId: string, scale = 1) => {
      repo.insertEventSync({
        eventType: 'memory.search.requested', requestId, ownerId, outcome: 'success',
        extraData: { ranking_version: `ranking-${ownerId}` }
      });
      repo.insertEventSync({
        eventType: 'memory.search.candidates_retrieved', requestId, ownerId, outcome: 'success',
        extraData: {
          candidate_count: 20 * scale,
          text_candidate_count: 12 * scale,
          vector_candidate_count: 14 * scale,
          union_candidate_count: 20 * scale
        }
      });
      repo.insertEventSync({
        eventType: 'memory.search.reranked', requestId, ownerId, outcome: 'success',
        extraData: { candidate_count: 10 * scale, reranked_count: 10 * scale }
      });
      repo.insertEventSync({
        eventType: 'memory.search.selected', requestId, ownerId, outcome: 'success',
        extraData: { selected_count: 5 * scale }
      });
    };
    recordFunnel('o1', 'r1');
    recordFunnel('o2', 'r2', 10);

    const result = repo.querySearchQuality('24h', { owner_id: 'o1' });
    expect(result).toMatchObject({
      text_candidate_count: 12,
      vector_candidate_count: 14,
      union_candidate_count: 20,
      reranked_count: 10,
      selected_count: 5,
      avg_candidate_count: 20,
      top_k_selected_rate: 0.25,
      ranking_versions: ['ranking-o1'],
      rejection_rate: null,
      rejection_decided_count: 0,
      fail_open_count: 0,
    });
  });

  it('querySearchQuality 기각률은 off·fail_open·키 없는 reranked를 분모에서 뺀다', () => {
    const record = (requestId: string, ownerId: string, extraData: Record<string, unknown>) => {
      repo.insertEventSync({
        eventType: 'memory.search.reranked',
        requestId,
        ownerId,
        outcome: 'success',
        extraData,
      });
    };
    record('d-rejected', 'o1', { rejection_gate_verdict: 'rejected', rejection_gate_top_score: 0.05 });
    record('d-passed', 'o1', { rejection_gate_verdict: 'passed', rejection_gate_top_score: 0.9 });
    record('d-open', 'o1', { rejection_gate_verdict: 'fail_open', rejection_gate_top_score: null });
    record('d-off', 'o1', { rejection_gate_verdict: 'off', rejection_gate_top_score: null });
    record('d-not-asked', 'o1', { rejection_gate_verdict: 'not_asked', rejection_gate_top_score: null, rejection_gate_withheld: 3 });
    record('d-missing', 'o1', { candidate_count: 0, reranked_count: 0 });
    record('d-other', 'o2', { rejection_gate_verdict: 'rejected', rejection_gate_top_score: 0.01 });

    expect(repo.querySearchQuality('24h', { owner_id: 'o1' })).toMatchObject({
      rejection_rate: 1 / 2,
      rejection_decided_count: 2,
      fail_open_count: 1,
    });
    expect(repo.querySearchQuality('24h', { owner_id: 'o2' })).toMatchObject({
      rejection_rate: 1,
      rejection_decided_count: 1,
      fail_open_count: 0,
    });

    repo.insertEventSync({
      eventType: 'memory.search.reranked',
      requestId: 'd-off-only',
      ownerId: 'o3',
      outcome: 'success',
      extraData: { rejection_gate_verdict: 'off', rejection_gate_top_score: null },
    });
    expect(repo.querySearchQuality('24h', { owner_id: 'o3' })).toMatchObject({
      rejection_rate: null,
      rejection_decided_count: 0,
      fail_open_count: 0,
    });
  });

  it('memory.injection.item_filtered 는 recall 기각률 집계에 섞이지 않는다 (#1682)', () => {
    repo.insertEventSync({
      eventType: 'memory.search.reranked',
      requestId: 'r-passed',
      ownerId: 'inj-o',
      outcome: 'success',
      extraData: { rejection_gate_verdict: 'passed', rejection_gate_top_score: 0.9 },
    });
    repo.insertEventSync({
      eventType: 'memory.search.reranked',
      requestId: 'r-rejected',
      ownerId: 'inj-o',
      outcome: 'success',
      extraData: { rejection_gate_verdict: 'rejected', rejection_gate_top_score: 0.05 },
    });
    const before = repo.querySearchQuality('24h', { owner_id: 'inj-o' });
    expect(before).toMatchObject({ rejection_rate: 1 / 2, rejection_decided_count: 2 });

    repo.insertEventSync({
      eventType: 'memory.injection.item_filtered',
      requestId: 'inj-1',
      ownerId: 'inj-o',
      outcome: 'success',
      extraData: {
        rejection_gate_verdict: 'rejected',
        rejection_gate_top_score: 0.01,
        item_filter_threshold: 0.5,
        item_filter_kept: 0,
        item_filter_dropped: 5,
        item_filter_empty: true,
      },
    });

    expect(repo.querySearchQuality('24h', { owner_id: 'inj-o' })).toMatchObject({
      rejection_rate: before.rejection_rate,
      rejection_decided_count: before.rejection_decided_count,
      fail_open_count: before.fail_open_count,
      search_count: before.search_count,
      selected_count: before.selected_count,
    });
  });

  it('hasPriorWriteCompletedWithContentHash는 동일 owner·해시·기간 내 완료 이벤트를 본다', () => {
    const since = new Date(Date.now() - 3600_000).toISOString();
    const hash = 'abcd1234ef567890';
    repo.insertEventSync({
      eventType: 'memory.write.completed',
      requestId: 'w1',
      ownerId: 'u1',
      outcome: 'success',
      extraData: { content_hash: hash, memory_type: 'semantic', is_duplicate: false }
    });
    expect(repo.hasPriorWriteCompletedWithContentHash('u1', hash, since)).toBe(true);
    expect(repo.hasPriorWriteCompletedWithContentHash('u2', hash, since)).toBe(false);
  });
});
