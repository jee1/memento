/**
 * zero_fill 로 지운 기억의 글은 DB 파일과 WAL 어디에도 바이트로 남지 않는다.
 * 감사 표(memory_supersede_event, procedural_execution_evidence)는 지운 뒤에도 id 와 해시를 남긴다.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WipeMemoryTool } from '../wipe-memory-tool.js';
import type { ToolContext } from '../../../../tools/types.js';
import { applySchema } from '../../../../infrastructure/database/sqlite/apply-schema.js';
import { configureSqliteSession } from '../../../../infrastructure/database/sqlite/init-sqlite-session.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';

const CONTENT_MARK = 'ZQXWIPECONTENT4417';
const TAG_MARK = 'ZQXWIPETAG4417';

describe('WipeMemoryTool leaves no bytes of the wiped memory', () => {
  let dir: string;
  let path: string;
  let db: Database.Database;
  let context: ToolContext;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'wipe-bytes-'));
    path = join(dir, 'memory.db');
    db = new Database(path);
    await configureSqliteSession(db);
    applySchema(db);
    context = { db, services: {} as any, agentId: 'admin-agent' };
    for (let i = 0; i < 50; i++) {
      createTestMemory(db, { content: `filler memory ${i} `.repeat(20), type: 'episodic', tags: ['filler'] });
    }
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function occurrences(marker: string): number {
    let n = 0;
    for (const file of [path, `${path}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      for (const needle of [marker, marker.toLowerCase()]) {
        for (let i = bytes.indexOf(needle); i !== -1; i = bytes.indexOf(needle, i + 1)) n++;
      }
    }
    return n;
  }

  it('overwrites content, tags and the FTS terms in the database file and WAL', async () => {
    const memId = createTestMemory(db, { content: `${CONTENT_MARK} `.repeat(3), type: 'episodic', tags: [TAG_MARK] });
    expect(occurrences(CONTENT_MARK)).toBeGreaterThan(0);
    expect(occurrences(TAG_MARK)).toBeGreaterThan(0);

    const result = await tool().handle({ id: memId, zero_fill: true }, context);
    const payload = JSON.parse(result.content[0].text);

    expect(occurrences(CONTENT_MARK)).toBe(0);
    expect(occurrences(TAG_MARK)).toBe(0);
    expect(payload.wal_checkpoint).toBe('complete');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM memory_item_fts WHERE memory_item_fts MATCH ?`).get(CONTENT_MARK)).toEqual({ n: 0 });
  });

  it('restores the connection secure_delete setting after the wipe', async () => {
    const memId = createTestMemory(db, { content: 'restore setting target', type: 'episodic' });
    const before = db.pragma('secure_delete', { simple: true });

    await tool().handle({ id: memId, zero_fill: true }, context);

    expect(db.pragma('secure_delete', { simple: true })).toBe(before);
  });

  it('answers busy without waiting when another connection holds an older snapshot', async () => {
    const memId = createTestMemory(db, { content: 'busy checkpoint target', type: 'episodic' });
    const reader = new Database(path);
    reader.pragma('busy_timeout = 60000');
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM memory_item').get();
    const started = Date.now();
    const result = await tool().handle({ id: memId, zero_fill: true }, context);
    reader.exec('COMMIT');
    reader.close();

    expect(JSON.parse(result.content[0].text).wal_checkpoint).toBe('busy');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(60000);
  });

  it('restores secure_delete when the wipe fails and rolls back', async () => {
    const memId = createTestMemory(db, { content: 'failing wipe target', type: 'episodic' });
    db.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit blocked'); END;`);
    const before = db.pragma('secure_delete', { simple: true });

    await expect(tool().handle({ id: memId, zero_fill: true }, context)).rejects.toThrow('audit blocked');

    expect(db.pragma('secure_delete', { simple: true })).toBe(before);
    expect(db.prepare('SELECT id FROM memory_item WHERE id = ?').get(memId)).toBeDefined();
  });

  it('restores secure_delete FAST by name', async () => {
    const memId = createTestMemory(db, { content: 'fast setting target', type: 'episodic' });
    db.pragma('secure_delete = FAST');

    await tool().handle({ id: memId, zero_fill: true }, context);

    expect(db.pragma('secure_delete', { simple: true })).toBe(2);
  });

  it('keeps the audit rows that record the wiped memory by id and hash', async () => {
    const memId = createTestMemory(db, { content: 'audited target', type: 'procedural' });
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO memory_supersede_event (id, action, old_memory_id, new_memory_id, actor, old_content_sha256, created_at)
       VALUES ('sse-1', 'applied', ?, 'mem-new', 'tester', 'sha-old', ?)`,
    ).run(memId, now);
    db.prepare(
      `INSERT INTO procedural_execution_evidence
         (id, run_id, memory_id, content_sha256, case_id, kind, environment, tool_version, outcome, created_at)
       VALUES ('pee-1', 'run-1', ?, 'sha', 'case-1', 'replay', 'test', '1', 'success', ?)`,
    ).run(memId, now);

    await tool().handle({ id: memId, zero_fill: true }, context);

    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_supersede_event WHERE old_memory_id = ?').get(memId)).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedural_execution_evidence WHERE memory_id = ?').get(memId)).toEqual({ n: 1 });
  });
});

function tool(): WipeMemoryTool {
  return new WipeMemoryTool();
}
