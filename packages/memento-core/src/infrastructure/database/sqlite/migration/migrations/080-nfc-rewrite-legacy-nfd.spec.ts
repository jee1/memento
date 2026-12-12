import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestDatabase, setupTestDatabase } from '../../../../../../test/helpers/test-database.js';
import { buildFTSQuery } from '../../../../../domains/search/algorithms/search-engine/search-engine-fts-query.js';
import { reconfirmSameContentMemory } from '../../../../../domains/memory/repositories/memory-item-repository.js';
import { buildAudioBlock, replaceTranscriptionLine } from '../../../../../domains/memory/attachment/attachment-body.js';
import { SupersedeCandidateRepository } from '../../../../../domains/memory/supersede/supersede-candidate-repository.js';
import { rewriteLegacyNfdMemoryRows } from '../../../../../shared/utils/legacy-nfd-rewrite.js';
import { NfcRewriteLegacyNfdMigration } from './080-nfc-rewrite-legacy-nfd.js';

const nfd = (text: string) => text.normalize('NFD');
const isNfc = (text: string | null) => text === null || text === text.normalize('NFC');

function insertLegacy(db: Database.Database, id: string, content: string, extra: Record<string, string | null> = {}) {
  const columns = ['id', 'type', 'content', ...Object.keys(extra)];
  db.prepare(`INSERT INTO memory_item (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(id, 'semantic', content, ...Object.values(extra));
}

function ftsIds(db: Database.Database, query: string): string[] {
  return (db.prepare(
    `SELECT m.id FROM memory_item_fts CROSS JOIN memory_item m ON memory_item_fts.rowid = m.rowid
     WHERE memory_item_fts MATCH ? ORDER BY m.id`,
  ).all(buildFTSQuery(query)) as Array<{ id: string }>).map((r) => r.id);
}

describe('080 nfc rewrite of legacy NFD rows', () => {
  let db: Database.Database;
  const migration = new NfcRewriteLegacyNfdMigration();

  beforeEach(async () => {
    db = await setupTestDatabase();
  });
  afterEach(() => cleanupTestDatabase(db));

  it('rewrites every text column to NFC so search, filters and same-content checks see one form', async () => {
    insertLegacy(db, 'legacy', nfd('사과나무 회의 메모 café'), {
      tags: JSON.stringify([nfd('회의'), 'ascii']),
      source: nfd('맥북 파일'),
      project_id: nfd('프로젝트'),
      task_goal: nfd('배포 업데이트'),
      workflow_name: nfd('배포'),
      skill_name: nfd('스킬'),
      // \u 이스케이프로 쓴 NFD(파이썬 json.dumps 기본)와 \n 바로 뒤 결합 부호
      steps: '["\\u1100\\u1161 \\ub2e8\\uacc4", "a\\ñ"]',
      trigger_conditions: JSON.stringify({ [nfd('키')]: nfd('값') }),
      reflection_notes: JSON.stringify({ lessons_learned: nfd('교훈') }),
    });
    insertLegacy(db, 'plain', '평범한 NFC 본문', { tags: '["x"]' });
    const plainBefore = db.prepare("SELECT * FROM memory_item WHERE id = 'plain'").get();
    expect(ftsIds(db, '사과나무')).toEqual([]);

    await migration.up(db);
    await migration.validateAfter(db);

    const row = db.prepare("SELECT * FROM memory_item WHERE id = 'legacy'").get() as Record<string, string | null>;
    expect(row).toMatchObject({
      content: '사과나무 회의 메모 café',
      source: '맥북 파일',
      project_id: '프로젝트',
      task_goal: '배포 업데이트',
      workflow_name: '배포',
      skill_name: '스킬',
    });
    expect(JSON.parse(row.tags!)).toEqual(['회의', 'ascii']);
    expect(JSON.parse(row.steps!)).toEqual(['가 단계', 'a\ñ']);
    expect(JSON.parse(row.trigger_conditions!)).toEqual({ 키: '값' });
    expect(JSON.parse(row.reflection_notes!)).toEqual({ lessons_learned: '교훈' });
    expect(Object.values(row).every((v) => typeof v !== 'string' || isNfc(v) || v.includes('̃'))).toBe(true);
    expect(db.prepare("SELECT * FROM memory_item WHERE id = 'plain'").get()).toEqual(plainBefore);

    expect(ftsIds(db, '사과나무')).toEqual(['legacy']);
    expect(ftsIds(db, '회의')).toEqual(['legacy']);
    expect(db.prepare("SELECT id FROM memory_item WHERE project_id = '프로젝트' AND workflow_name = '배포'").all())
      .toEqual([{ id: 'legacy' }]);
    expect(reconfirmSameContentMemory(
      db,
      { type: 'semantic', ownerId: null, projectId: '프로젝트', privacyScope: 'private' },
      '사과나무 회의 메모 café',
      { tags: undefined, numTimes: 1, mentionedAt: '2026-12-12T00:00:00.000Z', importance: undefined },
    )?.memoryId).toBe('legacy');
  });

  it('writes nothing and leaves secure_delete untouched on a DB without NFD text, and is a no-op the second time', async () => {
    insertLegacy(db, 'a', '이미 NFC', { tags: '["태그"]', steps: '[ "공백 모양 그대로" ]', project_id: '프로젝트' });
    db.prepare("INSERT INTO core_memory (core_id, agent_id, key, value) VALUES ('c1', 'agent', '설정', '값')").run();
    db.prepare("INSERT INTO knowledge_vault (vault_id, agent_id, key, value) VALUES ('v1', 'agent', '설정', '값')").run();
    db.prepare(`INSERT INTO agent_session (id, adapter_name, adapter_version, contract_version, project_id, status, started_at, last_event_at)
      VALUES ('s1', 'a', '1', 1, '프로젝트', 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`).run();
    const before = db.prepare('SELECT * FROM memory_item').all();
    const changesBefore = db.prepare('SELECT total_changes() AS n').get();
    const pragma = vi.spyOn(db, 'pragma');
    await migration.up(db);
    expect(pragma.mock.calls.filter(([source]) => String(source).includes('secure_delete'))).toEqual([]);
    pragma.mockRestore();
    expect(db.prepare('SELECT total_changes() AS n').get()).toEqual(changesBefore);
    expect(db.prepare('SELECT * FROM memory_item').all()).toEqual(before);

    insertLegacy(db, 'b', nfd('한글'));
    await migration.up(db);
    const once = db.prepare('SELECT * FROM memory_item ORDER BY id').all();
    const changesOnce = db.prepare('SELECT total_changes() AS n').get();
    await migration.up(db);
    expect(db.prepare('SELECT * FROM memory_item ORDER BY id').all()).toEqual(once);
    expect(db.prepare('SELECT total_changes() AS n').get()).toEqual(changesOnce);
  });

  it('rewrites a string inside JSON too deep to serialise without failing the migration', async () => {
    const deep = (inner: string) => `${'['.repeat(6000)}"${inner}"${']'.repeat(6000)}`;
    insertLegacy(db, 'deep', nfd('한글'), { steps: deep('\\u1100\\u1161') });
    await migration.up(db);
    const row = db.prepare("SELECT content, steps FROM memory_item WHERE id = 'deep'").get() as { content: string; steps: string };
    expect(row.content).toBe('한글');
    expect(row.steps).toBe(deep('가'));
  });

  it('finishes on a row whose JSON column holds a 16M-character string token and keeps the bytes outside it', async () => {
    const long = 'a'.repeat(16_000_000);
    const steps = (inner: string) => `[ 1e400 , "${long}${inner}" ]`;
    insertLegacy(db, 'long', '긴 단계', { steps: steps(nfd('가')) });
    await migration.up(db);
    await migration.validateAfter(db);
    const row = db.prepare("SELECT steps FROM memory_item WHERE id = 'long'").get() as { steps: string };
    expect(row.steps === steps('가')).toBe(true);
  }, 60_000);

  it('turns secure_delete on only while rewriting and restores the connection setting', async () => {
    const before = db.pragma('secure_delete', { simple: true });
    insertLegacy(db, 'a', nfd('한글'));
    await migration.up(db);
    expect(db.pragma('secure_delete', { simple: true })).toBe(before);
  });

  it('keeps both rows when NFC makes two rows the same text', async () => {
    insertLegacy(db, 'nfc', '같은 글');
    insertLegacy(db, 'nfd', nfd('같은 글'));
    insertLegacy(db, 'other-scope', nfd('같은 글'), { project_id: 'p2' });
    insertLegacy(db, 'nfd-twin', nfd('같은 글'));
    expect(rewriteLegacyNfdMemoryRows(db).sameContentPairs).toBe(3);
    expect(db.prepare("SELECT id, content FROM memory_item WHERE COALESCE(is_deleted, 0) = 0 ORDER BY id").all()).toEqual([
      { id: 'nfc', content: '같은 글' },
      { id: 'nfd', content: '같은 글' },
      { id: 'nfd-twin', content: '같은 글' },
      { id: 'other-scope', content: '같은 글' },
    ]);
  });

  it('finishes on a rerun after an interrupted run rolled back', async () => {
    insertLegacy(db, 'a', nfd('첫째'));
    insertLegacy(db, 'b', nfd('둘째'));
    db.exec(`CREATE TRIGGER stop_b BEFORE UPDATE ON memory_item WHEN OLD.id = 'b' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    // 실행기처럼 BEGIN IMMEDIATE 안에서 돌리고 실패하면 ROLLBACK 한다
    db.exec('BEGIN IMMEDIATE');
    await expect(migration.up(db)).rejects.toThrow('interrupted');
    db.exec('ROLLBACK');
    expect(db.prepare('SELECT content FROM memory_item ORDER BY id').all()).toEqual([{ content: nfd('첫째') }, { content: nfd('둘째') }]);
    db.exec('DROP TRIGGER stop_b');
    await migration.up(db);
    expect(db.prepare('SELECT content FROM memory_item ORDER BY id').all()).toEqual([{ content: '첫째' }, { content: '둘째' }]);
  });

  it('drops the embedding only of rows whose text changed', async () => {
    insertLegacy(db, 'changed', nfd('바뀜'));
    insertLegacy(db, 'same', '그대로');
    const addEmbedding = db.prepare(
      "INSERT INTO memory_embedding (memory_id, embedding_provider, embedding, dim) VALUES (?, 'tfidf', x'00000000', 1)",
    );
    addEmbedding.run('changed');
    addEmbedding.run('same');
    await migration.up(db);
    expect(db.prepare('SELECT memory_id FROM memory_embedding ORDER BY memory_id').all()).toEqual([{ memory_id: 'same' }]);
  });

  it('keeps an NFD core key when the NFC key already exists, and rewrites the rest', async () => {
    const add = db.prepare('INSERT INTO core_memory (core_id, agent_id, key, value) VALUES (?, ?, ?, ?)');
    add.run('c1', 'agent', '설정', 'NFC 값');
    add.run('c2', 'agent', nfd('설정'), nfd('옛 값'));
    add.run('c3', 'agent', nfd('다른'), nfd('값'));
    await migration.up(db);
    expect(db.prepare('SELECT core_id, key, value FROM core_memory ORDER BY core_id').all()).toEqual([
      { core_id: 'c1', key: '설정', value: 'NFC 값' },
      { core_id: 'c2', key: nfd('설정'), value: '옛 값' },
      { core_id: 'c3', key: '다른', value: '값' },
    ]);
  });

  it('keeps a whole NFD vault chain when the NFC key exists in any version, so the current value does not change', async () => {
    const add = db.prepare('INSERT INTO knowledge_vault (vault_id, agent_id, key, value, version) VALUES (?, ?, ?, ?, ?)');
    add.run('v-nfc-1', 'agent', '설정', 'NFC 값', 1);
    add.run('v-nfd-1', 'agent', nfd('설정'), '옛 값 1', 1);
    add.run('v-nfd-2', 'agent', nfd('설정'), '옛 값 2', 2);
    add.run('v-only-1', 'agent', nfd('다른'), '값', 1);
    add.run('v-only-2', 'agent', nfd('다른'), '값 2', 2);
    await migration.up(db);
    const keys = Object.fromEntries((db.prepare('SELECT vault_id, key FROM knowledge_vault').all() as Array<{ vault_id: string; key: string }>)
      .map((r) => [r.vault_id, r.key]));
    expect(keys).toEqual({ 'v-nfc-1': '설정', 'v-nfd-1': nfd('설정'), 'v-nfd-2': nfd('설정'), 'v-only-1': '다른', 'v-only-2': '다른' });
  });

  it('moves supersede decisions bound to the old content hash to the rewritten content', async () => {
    const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    insertLegacy(db, 'old', nfd('옛 결정'));
    insertLegacy(db, 'new', '새 결정');
    db.prepare(`INSERT INTO memory_supersede_event (id, action, old_memory_id, new_memory_id, actor, old_content_sha256, new_content_sha256, created_at)
      VALUES ('e1', 'kept', 'old', 'new', 'user', ?, ?, '2026-12-01T00:00:00Z')`).run(sha(nfd('옛 결정')), sha('새 결정'));
    await migration.up(db);
    expect(db.prepare("SELECT old_content_sha256, new_content_sha256 FROM memory_supersede_event WHERE id = 'e1'").get())
      .toEqual({ old_content_sha256: sha('옛 결정'), new_content_sha256: sha('새 결정') });
  });

  it('keeps a dismissed supersede pair dismissed after both bodies and the project id are rewritten', async () => {
    const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
    const project = nfd('프로젝트');
    insertLegacy(db, 'old', nfd('옛 결정'), { project_id: project, privacy_scope: 'private' });
    insertLegacy(db, 'new', nfd('새 결정'), { project_id: project, privacy_scope: 'private' });
    db.prepare(`INSERT INTO memory_supersede_candidate (id, old_memory_id, new_memory_id, project_id, privacy_scope, memory_type, verdict,
      rationale, old_content_sha256, new_content_sha256, provider, model, prompt_version, input_hash, created_at, dismissed_at)
      VALUES ('c1', 'old', 'new', ?, 'private', 'semantic', 'confirmed', 'r', ?, ?, 'p', 'm', 'v1', 'h', '2026-12-01', '2026-12-02')`)
      .run(project, sha(nfd('옛 결정')), sha(nfd('새 결정')));
    await migration.up(db);
    const repository = new SupersedeCandidateRepository(db);
    expect(repository.hasDismissedPair('old', 'new', sha('옛 결정'), sha('새 결정'))).toBe(true);
    expect(repository.hasJudgedPair({ oldMemoryId: 'old', newMemoryId: 'new', oldContentSha256: sha('옛 결정'),
      newContentSha256: sha('새 결정'), ownerId: null, projectId: '프로젝트', privacyScope: 'private', memoryType: 'semantic' })).toBe(true);
  });

  it('rewrites agent session project ids so session context still matches the rewritten memories', async () => {
    db.prepare(`INSERT INTO agent_session (id, adapter_name, adapter_version, contract_version, project_id, status, started_at, last_event_at)
      VALUES ('s1', 'a', '1', 1, ?, 'ACTIVE', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`).run(nfd('프로젝트'));
    await migration.up(db);
    expect(db.prepare("SELECT project_id FROM agent_session WHERE id = 's1'").get()).toEqual({ project_id: '프로젝트' });
  });

  it('keeps the layout of a JSON column and counts only rows whose body changed as same-content pairs', async () => {
    const notes = JSON.stringify({ lessons_learned: nfd('검색') }, null, 2);
    insertLegacy(db, 'a', '같은 글', { reflection_notes: notes, tags: JSON.stringify([nfd('태그')]) });
    insertLegacy(db, 'b', '같은 글');
    expect(rewriteLegacyNfdMemoryRows(db).sameContentPairs).toBe(0);
    expect(db.prepare("SELECT reflection_notes FROM memory_item WHERE id = 'a'").get())
      .toEqual({ reflection_notes: JSON.stringify({ lessons_learned: '검색' }, null, 2) });
  });

  it('keeps the pending transcription line findable in a rewritten body', async () => {
    const block = buildAudioBlock(1, { sha256: 'a'.repeat(64), description: nfd('회의 녹음') });
    insertLegacy(db, 'audio', `${nfd('녹음 메모')}\n\n${block}`);
    await migration.up(db);
    const { content } = db.prepare("SELECT content FROM memory_item WHERE id = 'audio'").get() as { content: string };
    expect(content.startsWith('녹음 메모')).toBe(true);
    expect(replaceTranscriptionLine(content, 'a'.repeat(64), '받아쓴 글')).toContain('받아쓴 글');
  });
});
