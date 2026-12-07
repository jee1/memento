/**
 * #1972: 재기동 뒤에도 쓰는 수면 정리 캐시. 군집 판정 점수와 라벨을 뗀 군집용 벡터.
 * 둘 다 본문에서 다시 만들 수 있는 값이라 호출부는 읽기와 쓰기 실패를 삼키고 다시 계산한다.
 */

import type Database from 'better-sqlite3';
import { decodeFloat32Embedding, encodeFloat32Embedding } from '../../../shared/utils/embedding-serialization.js';

/** SQLITE_MAX_VARIABLE_NUMBER 보다 한참 작게 나눈다. */
const CHUNK = 500;
/** 하루 안에 쓴 점수는 다시 쓰지 않는다. 매시간 맞히는 쌍마다 쓰기가 나가지 않게 한다. */
const TOUCH_AFTER_MS = 24 * 60 * 60 * 1000;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) {
    out.push(items.slice(i, i + CHUNK));
  }
  return out;
}

export class ClusterJudgeScoreRepository {
  constructor(private readonly db: Database.Database) {}

  /** 이 scope(모델과 질문 판)의 점수를 오래 안 쓴 것부터 돌려준다. 읽기만 한다(읽기 전용 연결에서도 돈다). */
  load(scope: string, limit: number): Array<[string, number]> {
    const rows = this.db
      .prepare('SELECT cache_key, score FROM cluster_judge_score WHERE scope = ? ORDER BY last_used_at DESC LIMIT ?')
      .all(scope, limit) as Array<{ cache_key: string; score: number }>;
    return rows.reverse().map(row => [row.cache_key, row.score]);
  }

  /** 다른 scope 의 행과 limit 밖의 오래된 행을 지운다. 이 표를 쓰는 판정기는 서버의 하나라고 본다(모델이나 질문 판이 바뀌면 옛 점수는 쓸모없다) */
  prune(scope: string, limit: number): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM cluster_judge_score WHERE scope != ?').run(scope);
      this.db
        .prepare(
          `DELETE FROM cluster_judge_score WHERE scope = ? AND cache_key NOT IN (
             SELECT cache_key FROM cluster_judge_score WHERE scope = ? ORDER BY last_used_at DESC LIMIT ?)`
        )
        .run(scope, scope, limit);
    })();
  }

  save(scope: string, entries: Array<[string, number]>): void {
    const now = new Date().toISOString();
    const upsert = this.db.prepare(
      `INSERT INTO cluster_judge_score (cache_key, scope, score, last_used_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET score = excluded.score, last_used_at = excluded.last_used_at`
    );
    this.db.transaction(() => {
      for (const [key, score] of entries) {
        upsert.run(key, scope, score, now);
      }
    })();
  }

  touch(keys: string[]): void {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - TOUCH_AFTER_MS).toISOString();
    this.db.transaction(() => {
      for (const part of chunks(keys)) {
        this.db
          .prepare(
            `UPDATE cluster_judge_score SET last_used_at = ? WHERE last_used_at < ? AND cache_key IN (${part.map(() => '?').join(',')})`
          )
          .run(now.toISOString(), staleBefore, ...part);
      }
    })();
  }

  remove(keys: string[]): void {
    this.db.transaction(() => {
      for (const part of chunks(keys)) {
        this.db
          .prepare(`DELETE FROM cluster_judge_score WHERE cache_key IN (${part.map(() => '?').join(',')})`)
          .run(...part);
      }
    })();
  }
}

export interface LabelFreeVectorRow {
  id: string;
  key: string;
  vector: number[];
}

export class LabelFreeVectorRepository {
  constructor(private readonly db: Database.Database) {}

  loadAll(): LabelFreeVectorRow[] {
    const rows = this.db
      .prepare('SELECT memory_id, content_key, embedding FROM consolidation_label_free_vector')
      .all() as Array<{ memory_id: string; content_key: string; embedding: Buffer }>;
    return rows.map(row => ({
      id: row.memory_id,
      key: row.content_key,
      vector: Array.from(decodeFloat32Embedding(row.embedding))
    }));
  }

  save(rows: LabelFreeVectorRow[]): void {
    const now = new Date().toISOString();
    // 실행 중에 지워진 기억의 행만 외래키 위반으로 건너뛰고 나머지는 남는다(한 행 때문에 전체가 되돌아가지 않게).
    // memory_item 을 여기서 읽지 않는다: 그 표의 SQL 은 기억 저장소에만 둔다(tests/memory-item-sql-freeze.spec.ts)
    const upsert = this.db.prepare(
      `INSERT INTO consolidation_label_free_vector (memory_id, content_key, embedding, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(memory_id) DO UPDATE SET content_key = excluded.content_key,
         embedding = excluded.embedding, updated_at = excluded.updated_at`
    );
    this.db.transaction(() => {
      for (const row of rows) {
        try {
          upsert.run(row.id, row.key, encodeFloat32Embedding(row.vector), now);
        } catch (error) {
          if ((error as { code?: string }).code !== 'SQLITE_CONSTRAINT_FOREIGNKEY') throw error;
        }
      }
    })();
  }

  remove(ids: string[]): void {
    this.db.transaction(() => {
      for (const part of chunks(ids)) {
        this.db
          .prepare(`DELETE FROM consolidation_label_free_vector WHERE memory_id IN (${part.map(() => '?').join(',')})`)
          .run(...part);
      }
    })();
  }
}
