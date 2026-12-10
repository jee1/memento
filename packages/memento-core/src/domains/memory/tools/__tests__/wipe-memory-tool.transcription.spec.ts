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
import { claimNextJob, insertTranscriptionJob, renewLease, type TranscriptionJobState } from '../../attachment/attachment-transcription-job.js';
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
      for (let i = bytes.indexOf(marker); i !== -1; i = bytes.indexOf(marker, i + 1)) n++;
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

  /** 본문과 origin_source 에 sha256 이 없는 기억의 작업 행만 sha256 을 든다. 일꾼이 점유와 연장으로 행을 고쳐 썼다 */
  function claimedJobOnly(): { memId: string; sha: string } {
    const sha = randomBytes(32).toString('hex');
    const memId = createTestMemory(db, { content: '회의 녹음', type: 'episodic' });
    for (let i = 0; i < 5; i++) {
      insertTranscriptionJob(db, { id: `fill${i}`, memoryId: `mem-fill-${i}`, sha256: randomBytes(32).toString('hex'), spoolExt: 'wav', sizeBytes: 4, durationMs: 1000, textBudget: 15000, createdAt: '2001-01-01T00:00:00.000Z' });
    }
    insertTranscriptionJob(db, { id: 'target', memoryId: memId, sha256: sha, spoolExt: 'wav', sizeBytes: 4, durationMs: 1000, textBudget: 15000, createdAt: '2000-01-01T00:00:00.000Z' });
    const owner = JSON.stringify({ bootId: 'other-boot', pidNs: 'other-ns', pid: 999_999, startTime: '1' });
    expect(claimNextJob(db, owner, Date.now())?.id).toBe('target');
    for (let i = 1; i <= 3; i++) renewLease(db, 'target', owner, Date.now() + i * 30_000);
    db.pragma('wal_checkpoint(TRUNCATE)');
    return { memId, sha };
  }

  it('연결은 secure_delete = FAST 로 열린다: wipe 밖에서 고쳐 쓰거나 지운 칸도 0 으로 채운다', () => {
    // 옛 칸이 남는지는 쪽 배치에 달려 아래 흐름 시험만으로는 늘 드러나지 않는다(맨 SQLite 실험에서 잊기 뒤 1건, FAST 면 0건)
    expect(db.pragma('secure_delete', { simple: true })).toBe(2);
  });

  it('잊기(소프트 삭제 트리거)가 덮은 작업 행의 옛 sha256 이 빈 공간에 남지 않는다', () => {
    const { memId, sha } = claimedJobOnly();
    db.prepare('UPDATE memory_item SET is_deleted = 1, deleted_at = ? WHERE id = ?').run(new Date().toISOString(), memId);
    db.pragma('wal_checkpoint(TRUNCATE)');
    expect(occurrences(sha)).toBe(0);
  });

  it('점유와 연장으로 고쳐 쓴 행도 wipe 뒤 sha256 바이트가 남지 않는다', async () => {
    const { memId, sha } = claimedJobOnly();
    await new WipeMemoryTool().handle({ id: memId, zero_fill: true }, context);
    expect(occurrences(sha)).toBe(0);
  });
});
