import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostMark, processMarkOf } from '../attachment-proc.js';
import { createWorkDir, ensureSpoolRoot, hasSpoolFile, spoolPathFor, workDirFor } from '../attachment-stt-spool.js';
import { startAttachmentTranscription } from '../attachment-transcription-boot.js';
import { runTranscriptionCleanup } from '../attachment-transcription-cleanup.js';
import { claimNextJob, formatProcessMark, readJob, type ProcessMark } from '../attachment-transcription-job.js';
import { TranscriptionWorker } from '../attachment-transcription-worker.js';
import {
  fakeRunner,
  groupMembers,
  killAllSpawned,
  openFileDb,
  seedJob,
  spawnGroup,
  spoolRootOf,
  waitFor,
} from './transcription-test-kit.js';

let dir: string;
let dbFile: string;
let root: string;
let db: Database.Database;
const workers: TranscriptionWorker[] = [];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'stt-cleanup-'));
  mkdirSync(path.join(dir, 'data'));
  dbFile = path.join(dir, 'data', 'memory.db');
  root = spoolRootOf(dbFile);
  db = await openFileDb(dbFile);
});

afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  killAllSpawned();
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const PAST = Date.now() - 1000;

function makeRunning(jobId: string, owner: ProcessMark | string, child: ProcessMark | null, opts: { leaseUntil?: number; startedAt?: number } = {}): void {
  db.prepare(
    `UPDATE attachment_transcription_job SET state = 'running', attempts = 1, lease_owner = ?, lease_until = ?, child = ?, started_at = ? WHERE id = ?`,
  ).run(
    typeof owner === 'string' ? owner : formatProcessMark(owner),
    opts.leaseUntil ?? PAST,
    child ? formatProcessMark(child) : null,
    new Date(opts.startedAt ?? Date.now()).toISOString(),
    jobId,
  );
}

/** 시험이 띄운 프로세스의 pid 로 「죽은 주인」 표시를 만든다(시작 표시가 다르다) */
function deadOwner(): ProcessMark {
  return { ...processMarkOf(spawnGroup('sleep 30').pid), startTime: '1' };
}

const linux = process.platform === 'linux';

describe.skipIf(!linux)('되찾기 (spec 19.2)', () => {
  it('죽은 주인의 행: 자식 묶음(손자 포함)을 끝내고 queued 로 되돌린다. 다음 점유에서 끝까지 간다', async () => {
    const { jobId } = seedJob(db, root);
    const child = spawnGroup('sleep 30 & sleep 30');
    await waitFor(() => groupMembers(child.pid).length >= 2, 5000, 'grandchild');
    makeRunning(jobId, deadOwner(), processMarkOf(child.pid));

    runTranscriptionCleanup(db);

    await waitFor(() => groupMembers(child.pid).length === 0, 5000, 'child group gone');
    expect(readJob(db, jobId)).toMatchObject({ state: 'queued', lease_owner: null, lease_until: null, child: null, attempts: 1 });

    const fake = fakeRunner('sleep 0.1');
    const w = new TranscriptionWorker(db, { runner: fake.runner });
    workers.push(w);
    w.start();
    await waitFor(() => readJob(db, jobId)?.state === 'done', 8000, 'done');
    expect(fake.started).toEqual([jobId]);
  });

  it('깨졌거나 빈 lease_owner 는 죽은 주인으로 보고 되돌린다(대기열이 멈추지 않는다)', () => {
    const { jobId } = seedJob(db, root);
    makeRunning(jobId, 'not json', null);
    const { jobId: nullOwner } = seedJob(db, root);
    makeRunning(nullOwner, 'x', null);
    db.prepare('UPDATE attachment_transcription_job SET lease_owner = NULL WHERE id = ?').run(nullOwner);
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)?.state).toBe('queued');
    expect(readJob(db, nullOwner)?.state).toBe('queued');
  });

  it('쉬는 이 프로세스 일꾼이 주인인 기한 지난 행(오류로 끊긴 작업)은 되찾는다', () => {
    const { jobId } = seedJob(db, root);
    const self = formatProcessMark(processMarkOf(process.pid));
    makeRunning(jobId, self, null);
    runTranscriptionCleanup(db, { idleOwner: self });
    expect(readJob(db, jobId)?.state).toBe('queued');
  });

  it('살아 있는 주인(기한만 지남)은 건드리지 않는다', () => {
    const { jobId } = seedJob(db, root);
    makeRunning(jobId, processMarkOf(process.pid), null);
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)?.state).toBe('running');
  });

  it('다른 boot_id 의 자식 기록은 죽이지 않고 비운다', async () => {
    const { jobId } = seedJob(db, root);
    const child = spawnGroup('sleep 30');
    makeRunning(jobId, deadOwner(), { ...processMarkOf(child.pid), bootId: 'other-boot' });
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)).toMatchObject({ state: 'queued', child: null });
    expect(groupMembers(child.pid)).toContain(child.pid);
  });

  it('다른 네임스페이스의 주인은 started_at + 시간 상한 + 60초까지 기다린다', () => {
    const { jobId } = seedJob(db, root);
    const started = Date.now();
    const foreign: ProcessMark = { ...deadOwner(), pidNs: 'other-ns' };
    makeRunning(jobId, foreign, null, { startedAt: started });
    const timeLimitMs = () => 10_000;

    runTranscriptionCleanup(db, { now: started + 10_000 + 59_000, timeLimitMs });
    expect(readJob(db, jobId)?.state).toBe('running');

    runTranscriptionCleanup(db, { now: started + 10_000 + 61_000, timeLimitMs });
    expect(readJob(db, jobId)?.state).toBe('queued');
  });
});

describe.skipIf(!linux)('취소된 행과 자식 (spec 19.2, 7절)', () => {
  it('받아쓰는 중 기억을 지우면 그 자식이 끝나기 전에는 다음 작업을 잡지 않고, 정리가 자식, 사본, 행을 지운다', async () => {
    const first = seedJob(db, root);
    const second = seedJob(db, root);
    const owner = formatProcessMark(processMarkOf(process.pid));
    expect(claimNextJob(db, owner, Date.now())?.id).toBe(first.jobId);
    createWorkDir(root, first.jobId);
    const child = spawnGroup('sleep 30 & sleep 30');
    await waitFor(() => groupMembers(child.pid).length >= 2, 5000, 'grandchild');
    db.prepare(`UPDATE attachment_transcription_job SET child = ? WHERE id = ?`).run(formatProcessMark(processMarkOf(child.pid)), first.jobId);

    db.prepare(`UPDATE memory_item SET is_deleted = 1 WHERE id = ?`).run(first.memoryId);
    expect(readJob(db, first.jobId)).toMatchObject({ state: 'cancelled', memory_id: first.memoryId });
    expect(claimNextJob(db, owner, Date.now())).toBeNull();

    runTranscriptionCleanup(db);

    await waitFor(() => groupMembers(child.pid).length === 0, 5000, 'child group gone');
    expect(readJob(db, first.jobId)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM attachment_transcription_audio WHERE job_id = ?').get(first.jobId)).toEqual({ n: 0 });
    expect(hasSpoolFile(root, first.jobId, 'wav')).toBe(false);
    expect(existsSync(workDirFor(root, first.jobId))).toBe(false);
    expect(claimNextJob(db, owner, Date.now())?.id).toBe(second.jobId);
  });

  it('다른 네임스페이스의 자식이 남은 취소 행은 lease_until + 60초까지 남기고, lease_until 이 비면 바로 지운다', () => {
    const a = seedJob(db, root);
    const b = seedJob(db, root);
    const foreignChild = JSON.stringify({ bootId: hostMark().bootId, pidNs: 'other-ns', pid: 424242, startTime: '1' });
    const now = Date.now();
    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled', child = ?, lease_until = ? WHERE id = ?`).run(foreignChild, now, a.jobId);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled', child = ?, lease_until = NULL WHERE id = ?`).run(foreignChild, b.jobId);

    runTranscriptionCleanup(db, { now: now + 30_000 });
    expect(readJob(db, a.jobId)?.state).toBe('cancelled');
    expect(hasSpoolFile(root, a.jobId, 'wav')).toBe(true);
    expect(readJob(db, b.jobId)).toBeNull();

    runTranscriptionCleanup(db, { now: now + 61_000 });
    expect(readJob(db, a.jobId)).toBeNull();
    expect(hasSpoolFile(root, a.jobId, 'wav')).toBe(false);
  });
});

describe('사본 정리 (spec 19.5)', () => {
  it('사본 폴더가 링크이면 취소 행을 지우지 않고 남겨, 고친 뒤 사본과 행을 지운다', () => {
    const { jobId } = seedJob(db, root);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ?`).run(jobId);
    const real = `${root}-real`;
    renameSync(root, real);
    symlinkSync(real, root);
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)?.state).toBe('cancelled');
    expect(hasSpoolFile(real, jobId, 'wav')).toBe(true);
    unlinkSync(root);
    renameSync(real, root);
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)).toBeNull();
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });

  it('사본 폴더가 0755 로 넓어졌으면 0700 으로 좁히고 취소 행과 사본을 지운다 (#2109)', () => {
    const { jobId } = seedJob(db, root);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ?`).run(jobId);
    chmodSync(root, 0o755);
    runTranscriptionCleanup(db);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(readJob(db, jobId)).toBeNull();
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });

  it('행 없는 사본은 10분 지나야 지우고, 도는 작업 폴더는 남기고, done 행은 사본만 지운다', () => {
    ensureSpoolRoot(root);
    const young = path.join(root, 'young1.wav');
    const old = path.join(root, 'old1.wav');
    const oldWork = path.join(root, 'work-old1');
    writeFileSync(young, 'a');
    writeFileSync(old, 'a');
    mkdirSync(oldWork);
    const eleven = (Date.now() - 11 * 60_000) / 1000;
    utimesSync(old, eleven, eleven);
    utimesSync(oldWork, eleven, eleven);

    const running = seedJob(db, root);
    makeRunning(running.jobId, processMarkOf(process.pid), null, { leaseUntil: Date.now() + 60_000 });
    const work = createWorkDir(root, running.jobId);
    utimesSync(work, eleven, eleven);

    const done = seedJob(db, root);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'done' WHERE id = ?`).run(done.jobId);
    createWorkDir(root, done.jobId);

    runTranscriptionCleanup(db);
    runTranscriptionCleanup(db);

    expect(existsSync(young)).toBe(true);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldWork)).toBe(false);
    expect(existsSync(work)).toBe(true);
    expect(hasSpoolFile(root, running.jobId, 'wav')).toBe(true);
    expect(hasSpoolFile(root, done.jobId, 'wav')).toBe(false);
    expect(existsSync(workDirFor(root, done.jobId))).toBe(false);
    expect(readJob(db, done.jobId)?.state).toBe('done');
  });

  it('열린 트랜잭션이 있으면 이번 차례를 건너뛰고, 되돌려진 뒤 다음 차례에 지운다', () => {
    const { jobId } = seedJob(db, root);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ?`).run(jobId);
    db.exec('BEGIN');
    runTranscriptionCleanup(db);
    db.exec('ROLLBACK');
    expect(readJob(db, jobId)?.state).toBe('cancelled');
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(true);
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)).toBeNull();
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });

  it('작업 표가 없는 DB 와 사본 폴더가 없는 DB 에서도 던지지 않는다', async () => {
    const bare = new Database(':memory:');
    expect(() => runTranscriptionCleanup(bare)).not.toThrow();
    bare.close();

    const mem = new Database(':memory:');
    await (await import('../../../../infrastructure/database/sqlite/init-sqlite-session.js')).configureSqliteSession(mem);
    (await import('../../../../infrastructure/database/sqlite/apply-schema.js')).applySchema(mem);
    const { jobId } = seedJob(mem, root, { spool: false });
    mem.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ?`).run(jobId);
    runTranscriptionCleanup(mem);
    expect(readJob(mem, jobId)).toBeNull();
    mem.close();
  });

  it('wipe 뒤처럼 done 행이 취소로 바뀌면 그 사본도 지운다', () => {
    const { jobId, memoryId } = seedJob(db, root);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'done' WHERE id = ?`).run(jobId);
    writeFileSync(spoolPathFor(root, jobId, 'wav'), 'RIFF');
    db.prepare(`DELETE FROM memory_item WHERE id = ?`).run(memoryId);
    runTranscriptionCleanup(db);
    expect(readJob(db, jobId)).toBeNull();
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });

  it('기동: 실행기가 없으면(PR 1 운영) 일꾼 없이 정리만 한 번 돈다', async () => {
    const { jobId } = seedJob(db, root);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ?`).run(jobId);
    await expect(startAttachmentTranscription(db)).resolves.toBeNull();
    expect(readJob(db, jobId)).toBeNull();
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });
});
