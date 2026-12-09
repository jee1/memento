/**
 * scripts/restore-memory-db-from-corrupt.mjs 의 FTS 다시 채우기.
 * memory_item_fts 는 외부 content 표이고 트리거가 reflection_notes 를 정규화해 색인한다.
 * 복구 뒤 색인은 지금 본문을 같은 정규화로 새로 만든 색인과 같아야 하고, 노트의 낱말로 그 기억이 검색돼야 한다.
 */
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, initializeDatabase } from '../../packages/memento-core/src/infrastructure/database/sqlite/init.js';
import { normalizeReflectionNotes } from '../../packages/memento-core/src/shared/utils/reflection-notes-normalize.js';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const script = join(repoRoot, 'scripts/restore-memory-db-from-corrupt.mjs');
const root = mkdtempSync(join(tmpdir(), 'memento-restore-fts-'));
const template = join(root, 'template.db');
const NOTE_WORD = 'zqxnoteword';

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

function open(path: string) {
  const db = new Database(path);
  db.function('normalize_reflection_notes', { deterministic: true }, (value) => normalizeReflectionNotes(value as string | null));
  return db;
}

function seedMemories(path: string, prefix: string) {
  const db = open(path);
  const insert = db.prepare(
    `INSERT INTO memory_item (id, type, content, tags, reflection_notes, created_at) VALUES (?, 'procedural', ?, ?, ?, '2026-12-10T00:00:00.000Z')`,
  );
  insert.run(`${prefix}-notes`, `${prefix} memory with notes`, '["restore"]',
    JSON.stringify([{ failure_type: 'timeout', phase: 'execute', lesson: `${NOTE_WORD} retry with backoff` }]));
  insert.run(`${prefix}-plain`, `${prefix} memory without notes`, '["restore"]', null);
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

/** 원래 색인과, 지금 본문을 정규화해 새로 만든 색인의 (문서, 열, 위치, 용어) 목록 차이 문서 수 */
function indexDrift(db: Database.Database): number {
  db.exec(`
    DROP TABLE IF EXISTS v_actual; DROP TABLE IF EXISTS v_expected; DROP TABLE IF EXISTS fts_expected;
    CREATE VIRTUAL TABLE fts_expected USING fts5(content, tags, source, reflection_notes);
    INSERT INTO fts_expected(rowid, content, tags, source, reflection_notes)
      SELECT rowid, content, tags, source, normalize_reflection_notes(reflection_notes) FROM memory_item;
    CREATE VIRTUAL TABLE v_actual USING fts5vocab(memory_item_fts, instance);
    CREATE VIRTUAL TABLE v_expected USING fts5vocab(fts_expected, instance);
  `);
  const docs = (table: string) =>
    new Map(
      (db.prepare(
        `SELECT doc, group_concat(term || ':' || col || ':' || offset, '|') AS s
           FROM (SELECT doc, term, col, offset FROM ${table} ORDER BY doc, col, offset, term) GROUP BY doc`,
      ).all() as Array<{ doc: number; s: string }>).map((row) => [row.doc, row.s]),
    );
  const actual = docs('v_actual');
  const expected = docs('v_expected');
  let drift = 0;
  for (const doc of new Set([...actual.keys(), ...expected.keys()])) if (actual.get(doc) !== expected.get(doc)) drift += 1;
  return drift;
}

function assertIndexMatchesContent(target: string, noteMemoryId: string) {
  const db = open(target);
  try {
    const hits = db
      .prepare(`SELECT m.id FROM memory_item_fts JOIN memory_item m ON m.rowid = memory_item_fts.rowid WHERE memory_item_fts MATCH ?`)
      .all(NOTE_WORD) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).toEqual([noteMemoryId]);
    expect(indexDrift(db)).toBe(0);
    expect(() => db.prepare(`INSERT INTO memory_item_fts(memory_item_fts) VALUES('integrity-check')`).run()).not.toThrow();
  } finally {
    db.close();
  }
}

describe('restore-memory-db-from-corrupt FTS refill', () => {
  it('full restore leaves an FTS index equal to the normalized content, so a note word finds its memory', () => {
    const { source, target } = caseFiles();
    seedMemories(source, 'src');

    const result = restore(source, target);

    expect(result.status, result.output).toBe(0);
    assertIndexMatchesContent(target, 'src-notes');
  }, 120_000);

  it('merging memory_item into a target that already holds memories with notes keeps the index equal to the content', () => {
    const { source, target } = caseFiles();
    seedMemories(target, 'live');
    seedMemories(source, 'src');

    const result = restore(source, target, '--only-tables', 'memory_item');

    expect(result.status, result.output).toBe(0);
    assertIndexMatchesContent(target, 'src-notes');
  }, 120_000);

  it('merges into a target whose index was built from the stored notes, and the FTS triggers work afterwards', () => {
    const { source, target } = caseFiles();
    seedMemories(target, 'live');
    const live = open(target);
    live.exec(`INSERT INTO memory_item_fts(memory_item_fts) VALUES('rebuild')`); // indexes the stored JSON, not the normalized text
    live.close();
    seedMemories(source, 'src');

    const result = restore(source, target, '--only-tables', 'memory_item');

    expect(result.status, result.output).toBe(0);
    assertIndexMatchesContent(target, 'src-notes');
    const db = open(target);
    db.prepare(`UPDATE memory_item SET reflection_notes = ? WHERE id = 'src-plain'`)
      .run(JSON.stringify([{ lesson: 'zqxafterword' }]));
    expect(db.prepare(`SELECT count(*) AS n FROM memory_item_fts WHERE memory_item_fts MATCH 'zqxafterword'`).get()).toEqual({ n: 1 });
    expect(indexDrift(db)).toBe(0);
    db.close();
  }, 120_000);

  it('refills with the expressions of the target insert trigger', () => {
    const { source, target } = caseFiles();
    seedMemories(source, 'src');
    const live = open(target);
    live.exec(`
      DROP TRIGGER memory_item_fts_insert;
      CREATE TRIGGER memory_item_fts_insert AFTER INSERT ON memory_item BEGIN
        INSERT INTO memory_item_fts(rowid, content, tags, source, reflection_notes)
        VALUES (new.rowid, 'zqxtriggerword ' || new.content, new.tags, new.source, normalize_reflection_notes(new.reflection_notes));
      END;`);
    live.close();

    const result = restore(source, target, '--only-tables', 'memory_item');

    expect(result.status, result.output).toBe(0);
    const db = open(target);
    expect(db.prepare(`SELECT count(*) AS n FROM memory_item_fts WHERE memory_item_fts MATCH 'zqxtriggerword'`).get()).toEqual({ n: 2 });
    db.close();
  }, 120_000);

  it('reports an FTS refill error when the insert trigger has a WHEN clause', () => {
    const { source, target } = caseFiles();
    seedMemories(source, 'src');
    const live = open(target);
    live.exec(`
      DROP TRIGGER memory_item_fts_insert;
      CREATE TRIGGER memory_item_fts_insert AFTER INSERT ON memory_item WHEN new.is_deleted = 0 BEGIN
        INSERT INTO memory_item_fts(rowid, content, tags, source, reflection_notes)
        VALUES (new.rowid, new.content, new.tags, new.source, normalize_reflection_notes(new.reflection_notes));
      END;`);
    live.close();

    const result = restore(source, target, '--only-tables', 'memory_item');

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('memory_item_fts_insert trigger is missing or not a single INSERT');
  }, 120_000);

  it('reports an FTS refill error when the target has no insert trigger to take the indexed columns from', () => {
    const { source, target } = caseFiles();
    seedMemories(source, 'src');
    const live = open(target);
    live.exec('DROP TRIGGER memory_item_fts_insert');
    live.close();

    const result = restore(source, target, '--only-tables', 'memory_item');

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('memory_item_fts_insert trigger is missing');
  }, 120_000);
});
