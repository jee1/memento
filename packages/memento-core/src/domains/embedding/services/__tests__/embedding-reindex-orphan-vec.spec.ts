import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, initializeDatabase } from '../../../../infrastructure/database/sqlite/init.js';
import { EmbeddingReindexService } from '../embedding-reindex-service.js';

describe('EmbeddingReindexService orphan vec rows (#1893)', () => {
  let dir: string;
  let db: Awaited<ReturnType<typeof initializeDatabase>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'memento-orphan-vec-'));
    db = await initializeDatabase(join(dir, 'm.db'));
  });
  afterEach(() => {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  });

  const rowids = () =>
    db.prepare('SELECT rowid AS id FROM memory_item_vec_tfidf ORDER BY rowid').all().map((row) => (row as { id: number }).id);

  it('keeps the vec row of a memory whose reindex throws', async () => {
    db.prepare("INSERT INTO memory_item (id, type, content) VALUES ('mem_a', 'semantic', 'a')").run();
    const vector = JSON.stringify(Array(512).fill(0.1));
    const owned = Number(
      db.prepare(
        `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions)
         VALUES ('mem_a', 'tfidf', 'native', ?, 512, 512)`,
      ).run(vector).lastInsertRowid,
    );
    db.prepare('INSERT INTO memory_item_vec_tfidf (rowid, embedding) VALUES (CAST(999999 AS INTEGER), ?)').run(vector);
    expect(rowids()).toEqual([owned, 999999]);

    const result = await new EmbeddingReindexService(db, {
      isAvailable: () => true,
      createAndStoreEmbedding: () => Promise.reject(new Error('boom')),
    }).reindex({ provider: 'tfidf' });

    expect(result).toMatchObject({ failedCount: 1, orphanVecRowCount: 1 });
    expect(rowids()).toEqual([owned]);
  });

  it('covers every vec table of a new DB', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%USING vec0%' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual(['memory_item_vec_gemini', 'memory_item_vec_minilm', 'memory_item_vec_mock', 'memory_item_vec_openai', 'memory_item_vec_tfidf']);
  });
});
