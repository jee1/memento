import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasSpoolFile, workDirFor } from '../attachment-stt-spool.js';
import { readJob, type TranscriptionJobRow } from '../attachment-transcription-job.js';
import {
  TranscriptionWorker,
  workerWrite,
  type TranscriptionOutcome,
  type TranscriptionWorkerDeps,
} from '../attachment-transcription-worker.js';
import { fakeRunner, groupMembers, killAllSpawned, openFileDb, seedJob, spoolRootOf, waitFor } from './transcription-test-kit.js';

let dir: string;
let dbFile: string;
let root: string;
let db: Database.Database;
const workers: TranscriptionWorker[] = [];
const extraDbs: Database.Database[] = [];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'stt-worker-'));
  mkdirSync(path.join(dir, 'data'));
  dbFile = path.join(dir, 'data', 'memory.db');
  root = spoolRootOf(dbFile);
  db = await openFileDb(dbFile);
});

afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  killAllSpawned();
  for (const d of extraDbs.splice(0)) if (d.open) d.close();
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Results {
  calls: Array<{ jobId: string; outcome: TranscriptionOutcome }>;
}

function startWorker(
  onDb: Database.Database,
  runner: TranscriptionWorkerDeps['runner'],
  extra: Partial<TranscriptionWorkerDeps> = {},
): { worker: TranscriptionWorker; results: Results } {
  const results: Results = { calls: [] };
  const worker = new TranscriptionWorker(onDb, {
    runner,
    writeResult: (_db, job: TranscriptionJobRow, outcome) => {
      results.calls.push({ jobId: job.id, outcome });
      return true;
    },
    renewMs: 50,
    retryMs: 20,
    killGraceMs: 300,
    ...extra,
  });
  workers.push(worker);
  worker.start();
  return { worker, results };
}

const childOf = (jobId: string) => readJob(db, jobId)?.child ?? null;

describe.skipIf(process.platform !== 'linux')('TranscriptionWorker (spec 19.2)', () => {
  it('점유해 돌리고 끝내는 트랜잭션에서 결과 훅을 부른 뒤 done 으로, 사본과 작업 폴더는 지운다', async () => {
    const { jobId } = seedJob(db, root);
    const fake = fakeRunner('sleep 0.1');
    const { results } = startWorker(db, fake.runner);
    await waitFor(() => readJob(db, jobId)?.state === 'done', 8000, 'done');
    expect(results.calls).toEqual([{ jobId, outcome: { ok: true, text: '받아쓴 글', converter: 'stt:fake#000000000000' } }]);
    expect(readJob(db, jobId)).toMatchObject({ lease_owner: null, child: null, attempts: 1 });
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
    expect(existsSync(workDirFor(root, jobId))).toBe(false);
  });

  it('명령이 실패하면 결과 훅에 오류를 넘기고 행을 지운다', async () => {
    const { jobId } = seedJob(db, root);
    const { results } = startWorker(db, fakeRunner('exit 3').runner);
    await waitFor(() => readJob(db, jobId) === null, 8000, 'row deleted');
    expect(results.calls).toEqual([{ jobId, outcome: { ok: false, error: 'attachment_conversion_failed' } }]);
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });

  it('결과 쓰기가 던지면 실패 기록 훅을 한 번 부르고 행을 지운다 (#2110)', async () => {
    const { jobId } = seedJob(db, root);
    const failures: string[] = [];
    startWorker(db, fakeRunner('sleep 0.1').runner, {
      writeResult: () => {
        throw new Error('write failed');
      },
      recordWriteFailure: (_db, job) => {
        failures.push(job.id);
        throw new Error('record failed');
      },
    });
    await waitFor(() => readJob(db, jobId) === null, 8000, 'row deleted');
    expect(failures).toEqual([jobId]);
  });

  it('쓰기 규칙: 같은 연결에 열린 트랜잭션이 있으면 미루고, 그 트랜잭션이 되돌려져도 일꾼 쓰기는 남는다', async () => {
    expect(workerWrite(db, () => 1)).toBe(1);
    db.exec('BEGIN');
    expect(workerWrite(db, () => 1)).toBe('deferred');

    const { jobId } = seedJob(db, root);
    const fake = fakeRunner('sleep 0.1');
    const { worker } = startWorker(db, fake.runner);
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.started).toEqual([]);
    expect(db.inTransaction).toBe(true);
    db.exec('ROLLBACK');
    // seedJob 도 되돌려졌다. 트랜잭션 밖에서 다시 넣는다
    expect(readJob(db, jobId)).toBeNull();
    const again = seedJob(db, root);
    worker.wake();
    await waitFor(() => readJob(db, again.jobId)?.state === 'done', 8000, 'done after rollback');
    expect(fake.started).toEqual([again.jobId]);
  });

  it('받아쓰는 중 기억을 지우면 다음 연장에서 자식 묶음을 끝내고, 결과 훅을 부르지 않고, 사본과 행을 지운다', async () => {
    const { jobId, memoryId } = seedJob(db, root);
    const fake = fakeRunner('sleep 30 & sleep 30');
    const { results } = startWorker(db, fake.runner, { tickMs: 60_000 });
    await waitFor(() => childOf(jobId) !== null, 8000, 'child recorded');
    const pid = fake.pids[0]!;
    await waitFor(() => groupMembers(pid).length >= 2, 5000, 'grandchild');

    db.prepare(`UPDATE memory_item SET is_deleted = 1 WHERE id = ?`).run(memoryId);

    await waitFor(() => groupMembers(pid).length === 0, 8000, 'child group gone');
    await waitFor(() => readJob(db, jobId) === null, 8000, 'row deleted');
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
    expect(existsSync(workDirFor(root, jobId))).toBe(false);
    expect(results.calls).toEqual([]);
  });

  it('stop: 행을 queued 로 되돌리고 child 를 남기며, SIGTERM 을 무시하는 묶음도 끝낸다', async () => {
    const { jobId } = seedJob(db, root);
    const fake = fakeRunner(`trap '' TERM; sleep 30 & sleep 30`);
    const { worker } = startWorker(db, fake.runner);
    await waitFor(() => childOf(jobId) !== null, 8000, 'child recorded');
    const pid = fake.pids[0]!;
    await waitFor(() => groupMembers(pid).length >= 2, 5000, 'grandchild');

    await worker.stop();

    expect(readJob(db, jobId)).toMatchObject({ state: 'queued', lease_owner: null, lease_until: null });
    expect(childOf(jobId)).not.toBeNull();
    await waitFor(() => groupMembers(pid).length === 0, 5000, 'child group gone');
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(true);
  });

  it('세 번 끊긴 작업은 네 번째 점유에서 띄우지 않고 interrupted 로 끝낸다', async () => {
    const { jobId } = seedJob(db, root);
    const fake = fakeRunner('sleep 30');
    for (let i = 1; i <= 3; i += 1) {
      const { worker } = startWorker(db, fake.runner);
      await waitFor(() => fake.started.length === i && childOf(jobId) !== null && readJob(db, jobId)?.state === 'running', 8000, `run ${i}`);
      await worker.stop();
    }
    const { results } = startWorker(db, fake.runner);
    await waitFor(() => readJob(db, jobId) === null, 8000, 'row deleted');
    expect(fake.started).toHaveLength(3);
    expect(results.calls).toEqual([{ jobId, outcome: { ok: false, error: 'attachment_transcription_interrupted' } }]);
    expect(hasSpoolFile(root, jobId, 'wav')).toBe(false);
  });

  it('사본이 없는 행은 띄우지 않고 interrupted 로 끝낸다', async () => {
    const { jobId } = seedJob(db, root, { spool: false });
    const fake = fakeRunner();
    const { results } = startWorker(db, fake.runner);
    await waitFor(() => readJob(db, jobId) === null, 8000, 'row deleted');
    expect(fake.started).toEqual([]);
    expect(results.calls).toEqual([{ jobId, outcome: { ok: false, error: 'attachment_transcription_interrupted' } }]);
  });

  it('일꾼 셋이 연결 셋으로 같은 DB 파일을 써도 동시에 도는 받아쓰기는 하나다', async () => {
    const jobs = [seedJob(db, root), seedJob(db, root), seedJob(db, root), seedJob(db, root)].map((j) => j.jobId);
    const fake = fakeRunner('sleep 0.3');
    const conns = [db, await openFileDb(dbFile), await openFileDb(dbFile)];
    extraDbs.push(conns[1]!, conns[2]!);
    let maxRunning = 0;
    const poll = setInterval(() => {
      const n = (db.prepare(`SELECT COUNT(*) AS n FROM attachment_transcription_job WHERE state = 'running'`).get() as { n: number }).n;
      maxRunning = Math.max(maxRunning, n);
    }, 10);
    try {
      for (const c of conns) startWorker(c, fake.runner, { tickMs: 100 });
      await waitFor(() => jobs.every((id) => readJob(db, id)?.state === 'done'), 15000, 'all done');
    } finally {
      clearInterval(poll);
    }
    expect(maxRunning).toBe(1);
    expect(fake.maxConcurrent()).toBe(1);
    expect([...fake.started].sort()).toEqual([...jobs].sort());
  });

  it('연장 쓰기가 SQLite 오류를 던져도 서버를 내리지 않고, 표가 돌아오면 끝까지 간다', async () => {
    const { jobId } = seedJob(db, root);
    const fake = fakeRunner('sleep 0.6');
    startWorker(db, fake.runner);
    await waitFor(() => fake.started.length === 1, 5000, 'started');
    // 연장 문장이 「no such table」 로 던지게 표 이름을 잠깐 바꾼다(타이머 안의 throw 는 vitest 가 처리 안 된 오류로 잡는다)
    db.exec('ALTER TABLE attachment_transcription_job RENAME TO attachment_transcription_job_moved');
    await new Promise((r) => setTimeout(r, 200));
    db.exec('ALTER TABLE attachment_transcription_job_moved RENAME TO attachment_transcription_job');
    await waitFor(() => readJob(db, jobId)?.state === 'done', 8000, 'done');
  });
});
