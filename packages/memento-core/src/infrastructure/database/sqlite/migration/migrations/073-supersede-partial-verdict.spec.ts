import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemorySupersedeCandidateMigration } from './059-memory-supersede-candidate.js';
import { SupersedeCandidateDismissMigration } from './065-supersede-candidate-dismiss.js';
import { SupersedePartialVerdictMigration } from './073-supersede-partial-verdict.js';

const INSERT = `INSERT INTO memory_supersede_candidate (
  id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
  rationale, evidence_quote, old_content_sha256, new_content_sha256, provider, model,
  prompt_version, input_hash, llm_logical_request_id, created_at, dismissed_at
) VALUES (?, 'old', 'new', NULL, 'p', 'private', 'semantic', ?, 'r', 'q', 'a', 'b', 'gemini', 'm', 'v', ?, NULL,
          '2026-11-01T00:00:00.000Z', ?)`;

async function migratedTo065(): Promise<Database.Database> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE memory_item (id TEXT PRIMARY KEY);
           INSERT INTO memory_item (id) VALUES ('old'), ('new');`);
  await new MemorySupersedeCandidateMigration().up(db);
  await new SupersedeCandidateDismissMigration().up(db);
  return db;
}

describe('073-supersede-partial-verdict', () => {
  it('keeps existing rows and accepts partial with an old-side quote', async () => {
    const db = await migratedTo065();
    db.prepare(INSERT).run('c1', 'confirmed', 'h1', '2026-11-02T00:00:00.000Z');
    expect(() => db.prepare(INSERT).run('c2', 'partial', 'h2', null)).toThrow(/CHECK/);

    const migration = new SupersedePartialVerdictMigration();
    await migration.validateBefore(db);
    await migration.up(db);
    await migration.validateAfter(db);

    expect(db.prepare('SELECT id, verdict, project_id, dismissed_at, old_evidence_quote FROM memory_supersede_candidate').all()).toEqual([
      { id: 'c1', verdict: 'confirmed', project_id: 'p', dismissed_at: '2026-11-02T00:00:00.000Z', old_evidence_quote: null },
    ]);
    db.prepare(INSERT).run('c2', 'partial', 'h2', null);
    expect(() => db.prepare(INSERT).run('c3', 'retire', 'h3', null)).toThrow(/CHECK/);
    expect(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory_supersede_candidate' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name),
    ).toEqual(expect.arrayContaining(['idx_memory_supersede_candidate_new', 'idx_memory_supersede_candidate_old']));

    db.prepare("DELETE FROM memory_item WHERE id = 'new'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate').get()).toEqual({ n: 0 });
  });

  it('is a no-op when run twice', async () => {
    const db = await migratedTo065();
    const migration = new SupersedePartialVerdictMigration();
    await migration.up(db);
    db.prepare(INSERT).run('c1', 'partial', 'h1', null);
    await migration.up(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate').get()).toEqual({ n: 1 });
  });
});
