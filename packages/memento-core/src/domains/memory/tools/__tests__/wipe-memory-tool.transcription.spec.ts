/**
 * wipe_memory 가 지운 소리 기억의 받아쓰기 흔적 (#1937 spec 7절 표, 16절 단계 4 「삭제 경합」).
 * 대기, 진행, 끝 각각: 소리 sha256 바이트가 DB 파일과 WAL 에 없고, 작업 표에 그 기억 id 행이 없고, 사본과 작업 폴더가 없다.
 * 기억 id 는 memory_forgetting_event 에 남아 바이트로는 보지 않는다. 기능이 꺼진 설치(시험 기본값)에서도 돈다.
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WipeMemoryTool } from '../wipe-memory-tool.js';
import type { ToolContext } from '../../../../tools/types.js';
import { applySchema } from '../../../../infrastructure/database/sqlite/apply-schema.js';
import { configureSqliteSession } from '../../../../infrastructure/database/sqlite/init-sqlite-session.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { claimNextJob, insertTranscriptionJob, markJobDone, renewLease, type TranscriptionJobState } from '../../attachment/attachment-transcription-job.js';
import { runTranscriptionCleanup } from '../../attachment/attachment-transcription-cleanup.js';
import { mementoConfig } from '../../../../shared/config/index.js';

describe.skipIf(process.platform === 'win32')('wipe_memory removes transcription traces of the wiped memory', () => {
  let dir: string;
  let dbPath: string;
  let spool: string;
  let db: Database.Database;
  let context: ToolContext;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'wipe-stt-'));
    dbPath = join(dir, 'memory.db');
    spool = join(dir, 'tmp', 'stt-spool');
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    chmodSync(spool, 0o700);
    db = new Database(dbPath);
    await configureSqliteSession(db);
    applySchema(db);
    context = { db, services: {} as any, agentId: 'admin-agent' };
    for (let i = 0; i < 30; i++) createTestMemory(db, { content: `filler memory ${i} `.repeat(20), type: 'episodic' });
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function occurrences(marker: string): number {
    let n = 0;
    for (const file of [dbPath, `${dbPath}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      // 앞 16자만 찾는다. 새 칸이 옛 칸 뒤쪽을 덮으면 잘린 사본이 남는다
      const head = marker.slice(0, 16);
      for (let i = bytes.indexOf(head); i !== -1; i = bytes.indexOf(head, i + 1)) n++;
    }
    return n;
  }

  function audioMemory(state: TranscriptionJobState): { memId: string; sha: string; jobId: string } {
    const sha = randomBytes(32).toString('hex');
    const memId = createTestMemory(db, { content: `회의 녹음\n\n[첨부 1: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중\n원본 sha256: ${sha}`, type: 'episodic' });
    const transcription = state === 'done' ? 'done' : 'queued';
    db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(
      JSON.stringify({ attachments: [{ kind: 'audio', sha256: sha, size_bytes: 4, path: 'a.wav', duration_ms: 1000, converter: 'stt:python#0123456789ab', caller_description: false, transcription }] }),
      memId,
    );
    const jobId = `job${randomBytes(6).toString('hex')}`;
    insertTranscriptionJob(db, { id: jobId, memoryId: memId, sha256: sha, spoolExt: 'wav', sizeBytes: 4, durationMs: 1000, textBudget: 15000, createdAt: new Date().toISOString() });
    if (state !== 'queued') {
      // 다른 boot 의 주인과 자식 기록: 정리가 그 자식은 이미 없다고 보고 기록만 비운다
      const mark = JSON.stringify({ bootId: 'other-boot', pidNs: 'other-ns', pid: 999_999, startTime: '1' });
      db.prepare('UPDATE attachment_transcription_job SET state = ?, lease_owner = ?, lease_until = ?, child = ? WHERE id = ?')
        .run(state, state === 'running' ? mark : null, state === 'running' ? Date.now() + 120_000 : null, state === 'running' ? mark : null, jobId);
    }
    if (state !== 'done') {
      writeFileSync(join(spool, `${jobId}.wav`), 'RIFF', { mode: 0o600 });
      if (state === 'running') mkdirSync(join(spool, `work-${jobId}`), { mode: 0o700 });
    } else {
      // 끝내기 커밋 뒤 사본을 지우기 전에 서버가 죽은 경우
      writeFileSync(join(spool, `${jobId}.wav`), 'RIFF', { mode: 0o600 });
    }
    return { memId, sha, jobId };
  }

  for (const state of ['queued', 'running', 'done'] as const) {
    it(`${state}: sha256 바이트, 그 기억 id 의 작업 행, 사본과 작업 폴더가 남지 않는다`, async () => {
      expect(mementoConfig.attachmentsEnabled).toBe(false);
      const keep = audioMemory('queued');
      const { memId, sha, jobId } = audioMemory(state);
      expect(occurrences(sha)).toBeGreaterThan(0);

      const result = await new WipeMemoryTool().handle({ id: memId, zero_fill: true }, context);
      expect(JSON.parse(result.content[0].text).wal_checkpoint).toBe('complete');

      expect(occurrences(sha)).toBe(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM attachment_transcription_job WHERE memory_id = ? OR id = ?').get(memId, jobId)).toEqual({ n: 0 });
      expect(existsSync(join(spool, `${jobId}.wav`))).toBe(false);
      expect(existsSync(join(spool, `work-${jobId}`))).toBe(false);

      expect(db.prepare('SELECT state FROM attachment_transcription_job WHERE id = ?').get(keep.jobId)).toEqual({ state: 'queued' });
      expect(existsSync(join(spool, `${keep.jobId}.wav`))).toBe(true);
      expect(occurrences(keep.sha)).toBeGreaterThan(0);
    });
  }

  /**
   * 본문과 origin_source 에 sha256 이 없는 기억의 작업 행만 sha256 을 든다. 그 행을 먼저 넣고 같은 소리 표지 60개를 뒤에 넣어
   * sha256 표의 첫 쪽이 갈라지게 한다(옮겨진 옛 칸이 남는 자리). 일꾼이 점유, 연장, 끝내기로 작업 행을 고쳐 썼다
   */
  function workedJobOnly(): { memId: string; sha: string } {
    const sha = randomBytes(32).toString('hex');
    const memId = createTestMemory(db, { content: '회의 녹음', type: 'episodic' });
    insertTranscriptionJob(db, { id: 'target', memoryId: memId, sha256: sha, spoolExt: 'wav', sizeBytes: 4, durationMs: 1000, textBudget: 15000, createdAt: '2000-01-01T00:00:00.000Z' });
    for (let i = 0; i < 60; i++) {
      insertTranscriptionJob(db, { id: `fill${i}`, memoryId: `mem-fill-${i}`, sha256: randomBytes(32).toString('hex'), spoolExt: 'wav', sizeBytes: 4, durationMs: 1000, textBudget: 15000, createdAt: '2001-01-01T00:00:00.000Z' });
      db.prepare(`UPDATE attachment_transcription_job SET state = 'done' WHERE id = ?`).run(`fill${i}`);
    }
    const owner = JSON.stringify({ bootId: 'other-boot', pidNs: 'other-ns', pid: 999_999, startTime: '1' });
    expect(claimNextJob(db, owner, Date.now())?.id).toBe('target');
    for (let i = 1; i <= 3; i++) renewLease(db, 'target', owner, Date.now() + i * 30_000);
    expect(markJobDone(db, 'target', owner)).toBe(1);
    db.pragma('wal_checkpoint(TRUNCATE)');
    return { memId, sha };
  }

  it('잊은 뒤 정리가 작업 행을 지우면 sha256 바이트가 남지 않고, 연결의 secure_delete 는 그대로다', () => {
    const { memId, sha } = workedJobOnly();
    db.prepare('UPDATE memory_item SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(new Date().toISOString(), memId);
    runTranscriptionCleanup(db);
    db.pragma('wal_checkpoint(TRUNCATE)');
    expect(occurrences(sha)).toBe(0);
    expect(db.pragma('secure_delete', { simple: true })).toBe(0);
  });

  it('고쳐 쓴 작업 행과 갈라진 쪽도 wipe 뒤 sha256 바이트가 남지 않는다', async () => {
    const { memId, sha } = workedJobOnly();
    await new WipeMemoryTool().handle({ id: memId, zero_fill: true }, context);
    expect(occurrences(sha)).toBe(0);
  });
});
