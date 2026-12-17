/**
 * scripts/restore-memory-db-from-corrupt.mjs (#1886).
 * 복구 전에 셸이 원본을 그대로 담을 수 있는지 보고, 못 담으면 아무것도 쓰지 않고 멈춘다.
 * 복구 뒤에는 새 DB 와 스키마가 같고 vec 트리거와 vec 표가 다시 맞춰진다.
 */
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as sqliteVec from 'sqlite-vec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, initializeDatabase } from '../../packages/memento-core/src/infrastructure/database/sqlite/init.js';
import { normalizeReflectionNotes } from '../../packages/memento-core/src/shared/utils/reflection-notes-normalize.js';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const script = join(repoRoot, 'scripts/restore-memory-db-from-corrupt.mjs');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const root = mkdtempSync(join(tmpdir(), 'memento-restore-'));
const template = join(root, 'template.db');
const VEC_TRIGGERS = ['memory_embedding_vec_delete', 'memory_embedding_vec_insert', 'memory_embedding_vec_update'];

beforeAll(async () => {
  closeDatabase(await initializeDatabase(template));
}, 120_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
function caseFiles() {
  n += 1;
  const source = join(root, `source-${n}.db`);
  const target = join(root, `target-${n}.db`);
  copyFileSync(template, source);
  copyFileSync(template, target);
  return { source, target };
}

function seedSource(path: string, fill = 0.01) {
  const db = new Database(path);
  sqliteVec.load(db);
  db.function('normalize_reflection_notes', { deterministic: true }, (value) => normalizeReflectionNotes(value as string | null));
  db.prepare(`INSERT INTO memory_item (id, type, content, created_at) VALUES ('m-1', 'episodic', 'synthetic row', '2026-11-30T00:00:00.000Z')`).run();
  const vector = Buffer.from(new Float32Array(512).fill(fill).buffer);
  db.prepare(
    `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions) VALUES ('m-1', 'tfidf', 'native', ?, 512, 512)`,
  ).run(vector);
  db.close();
}

function restore(source: string, target: string, ...extra: string[]) {
  const child = spawnSync(process.execPath, [script, '--source', source, '--target', target, ...extra], {
    cwd: root,
    env: { ...process.env, HOME: root },
    encoding: 'utf8',
  });
  return { status: child.status, output: `${child.stdout}${child.stderr}` };
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

function triggers(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'memory_embedding_vec_%' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}

describe('restore-memory-db-from-corrupt (#1886)', () => {
  it('restores into a same-version shell with the same schema as a fresh DB, vec triggers and vec rows included', () => {
    const { source, target } = caseFiles();
    seedSource(source);

    const result = restore(source, target);

    expect(result.status, result.output).toBe(0);
    expect(triggers(target)).toEqual(VEC_TRIGGERS);
    const db = new Database(target, { readonly: true });
    sqliteVec.load(db);
    expect(db.prepare('SELECT count(*) AS c FROM memory_item').get()).toEqual({ c: 1 });
    expect(db.prepare('SELECT count(*) AS c FROM memory_item_vec_tfidf').get()).toEqual({ c: 1 });
    db.close();
    const compare = spawnSync(process.execPath, ['--import', tsx, join(repoRoot, 'scripts/compare-db-schema.ts'), target], {
      cwd: root,
      env: { ...process.env, HOME: root },
      encoding: 'utf8',
    });
    expect(compare.status, `${compare.stdout}${compare.stderr}`).toBe(0);
    expect(compare.stdout).toContain('differences\t0');
  }, 120_000);

  it('refuses a source with a column the shell lacks and leaves the shell unchanged', () => {
    const { source, target } = caseFiles();
    const db = new Database(source);
    db.exec('ALTER TABLE core_memory ADD COLUMN only_in_source INTEGER');
    db.close();
    const before = sha(target);

    const result = restore(source, target);

    expect(result.status, result.output).toBe(2);
    expect(result.output).toContain('column only in source: core_memory.only_in_source');
    expect(sha(target)).toBe(before);
  }, 60_000);

  it('refuses a source whose migration versions differ from the shell and leaves the shell unchanged', () => {
    const { source, target } = caseFiles();
    const db = new Database(source);
    const latest = (db.prepare('SELECT max(CAST(version AS REAL)) AS v FROM memento_schema_version').get() as { v: number }).v;
    db.prepare('DELETE FROM memento_schema_version WHERE CAST(version AS REAL) = ?').run(latest);
    db.close();
    const before = sha(target);

    const result = restore(source, target);

    expect(result.status, result.output).toBe(2);
    expect(result.output).toContain('migration versions differ');
    expect(sha(target)).toBe(before);
  }, 60_000);

  it('merges memory_embedding into a live DB that migrated further and replaces the vectors of reused ids', () => {
    const { source, target } = caseFiles();
    seedSource(target, 0.01);
    seedSource(source, 0.02);
    const live = new Database(target);
    live.prepare(`INSERT INTO memento_schema_version (version, migration_name, checksum) VALUES ('999.0', 'newer-than-source', 'test')`).run();
    live.close();

    const result = restore(source, target, '--only-tables', 'memory_embedding');

    expect(result.status, result.output).toBe(0);
    expect(triggers(target)).toEqual(VEC_TRIGGERS);
    const db = new Database(target, { readonly: true });
    sqliteVec.load(db);
    const row = db.prepare('SELECT embedding FROM memory_item_vec_tfidf').all() as Array<{ embedding: Buffer }>;
    db.close();
    expect(row).toHaveLength(1);
    expect(new Float32Array(row[0]!.embedding.buffer, row[0]!.embedding.byteOffset, 1)[0]).toBeCloseTo(0.02);
  }, 120_000);

  it('skips a wrong-length vector row, keeps the vec table filled, and still rebuilds the triggers', () => {
    const { source, target } = caseFiles();
    seedSource(target, 0.01);
    seedSource(source, 0.02);
    const src = new Database(source);
    src.function('normalize_reflection_notes', { deterministic: true }, (value) => normalizeReflectionNotes(value as string | null));
    src.exec('DROP TRIGGER memory_embedding_vec_insert'); // a corrupt source: the broken row never reached a vec table
    src.prepare(`INSERT INTO memory_item (id, type, content, created_at) VALUES ('m-2', 'episodic', 'synthetic row 2', '2026-11-30T00:00:00.000Z')`).run();
    src.prepare(
      `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions) VALUES ('m-2', 'tfidf', 'native', ?, 512, 512)`,
    ).run(Buffer.alloc(100));
    src.close();

    const result = restore(source, target, '--only-tables', 'memory_item,memory_embedding');

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('"skipped_wrong_length": 1');
    expect(triggers(target)).toEqual(VEC_TRIGGERS);
    const db = new Database(target, { readonly: true });
    sqliteVec.load(db);
    const rows = db.prepare('SELECT embedding FROM memory_item_vec_tfidf').all() as Array<{ embedding: Buffer }>;
    db.close();
    expect(rows).toHaveLength(1);
    expect(new Float32Array(rows[0]!.embedding.buffer, rows[0]!.embedding.byteOffset, 1)[0]).toBeCloseTo(0.02);
  }, 120_000);

  it('counts a NULL embedding among the skipped vector rows (#1888)', () => {
    const { source, target } = caseFiles();
    seedSource(target, 0.01);
    seedSource(source, 0.02);
    const src = new Database(source);
    src.function('normalize_reflection_notes', { deterministic: true }, (value) => normalizeReflectionNotes(value as string | null));
    src.exec('DROP TRIGGER memory_embedding_vec_insert'); // a corrupt source: the broken row never reached a vec table
    src.prepare(`INSERT INTO memory_item (id, type, content, created_at) VALUES ('m-2', 'episodic', 'synthetic row 2', '2026-11-30T00:00:00.000Z')`).run();
    src.prepare(
      `INSERT INTO memory_embedding (memory_id, embedding_provider, projection_type, embedding, dim, dimensions) VALUES ('m-2', 'tfidf', 'native', ?, 512, 512)`,
    ).run(null);
    src.close();

    const result = restore(source, target, '--only-tables', 'memory_item,memory_embedding');

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('"skipped_wrong_length": 1');
    expect(triggers(target)).toEqual(VEC_TRIGGERS);
    const db = new Database(target, { readonly: true });
    sqliteVec.load(db);
    const rows = db.prepare('SELECT embedding FROM memory_item_vec_tfidf').all() as Array<{ embedding: Buffer }>;
    db.close();
    expect(rows).toHaveLength(1);
    expect(new Float32Array(rows[0]!.embedding.buffer, rows[0]!.embedding.byteOffset, 1)[0]).toBeCloseTo(0.02);
  }, 120_000);

  it('refuses an --only-tables name that is not in the source and leaves the target unchanged', () => {
    const { source, target } = caseFiles();
    const before = sha(target);

    const result = restore(source, target, '--only-tables', 'memory_embeding');

    expect(result.status, result.output).toBe(2);
    expect(result.output).toContain('--only-tables names a table missing in source: memory_embeding');
    expect(sha(target)).toBe(before);
  }, 60_000);

  it('does not create a missing target', () => {
    const { source } = caseFiles();
    const target = join(root, 'missing-target.db');

    const result = restore(source, target);

    expect(result.status).not.toBe(0);
    expect(result.output).toContain('Target shell not found');
    expect(existsSync(target)).toBe(false);
  }, 60_000);
});
