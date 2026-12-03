import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemorySupersedeCandidateMigration } from './059-memory-supersede-candidate.js';
import { MemorySupersedePointerMigration } from './060-memory-supersede-pointer.js';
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
  await new MemorySupersedePointerMigration().up(db);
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

    expect(db.prepare('SELECT id, verdict, project_id, dismissed_at, old_evidence_quote, rejudge_requested_at FROM memory_supersede_candidate').all()).toEqual([
      { id: 'c1', verdict: 'confirmed', project_id: 'p', dismissed_at: '2026-11-02T00:00:00.000Z', old_evidence_quote: null, rejudge_requested_at: null },
    ]);
    db.prepare(INSERT).run('c2', 'partial', 'h2', null);
    expect(() => db.prepare(INSERT).run('c3', 'retire', 'h3', null)).toThrow(/CHECK/);
    expect(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory_supersede_candidate' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name),
    ).toEqual(expect.arrayContaining(['idx_memory_supersede_candidate_new', 'idx_memory_supersede_candidate_old']));

    db.prepare("DELETE FROM memory_item WHERE id = 'new'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_candidate').get()).toEqual({ n: 0 });
  });

  it('marks undismissed v2 confirmed rows for re-judging, lowers only never-applied ones to pending', async () => {
    const db = await migratedTo065();
    db.prepare(INSERT).run('open', 'confirmed', 'h1', null);
    db.prepare(INSERT).run('gone', 'confirmed', 'h2', '2026-11-02T00:00:00.000Z');
    db.prepare(INSERT).run('pend', 'pending', 'h3', null);
    db.exec(`INSERT INTO memory_item (id) VALUES ('old2');`);
    db.prepare(INSERT.replace("'old', 'new'", "'old2', 'new'")).run('applied', 'confirmed', 'h4', null);
    db.prepare(
      `INSERT INTO memory_supersede_event (id, action, old_memory_id, new_memory_id, candidate_id, actor, reason,
         old_content_sha256, new_content_sha256, created_at)
       VALUES ('e1', 'applied', 'old2', 'new', 'applied', 'session:x', NULL, 'a', 'b', '2026-11-03T00:00:00.000Z')`,
    ).run();

    await new SupersedePartialVerdictMigration().up(db);

    const rows = db
      .prepare('SELECT id, verdict, rationale, rejudge_requested_at IS NOT NULL AS marked FROM memory_supersede_candidate ORDER BY id')
      .all();
    expect(rows).toEqual([
      { id: 'applied', verdict: 'confirmed', rationale: 'r', marked: 1 },
      { id: 'gone', verdict: 'confirmed', rationale: 'r', marked: 0 },
      { id: 'open', verdict: 'pending', rationale: '[v2 확정, #1943 재판정 대기] r', marked: 1 },
      { id: 'pend', verdict: 'pending', rationale: 'r', marked: 0 },
    ]);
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
