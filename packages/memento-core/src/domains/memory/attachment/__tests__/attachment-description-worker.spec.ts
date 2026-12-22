import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { softDeleteMemoryItem } from '../../../forgetting/index.js';
import { type DescriptionJobRow, descriptionLease, insertDescriptionJob } from '../attachment-description-job.js';
import { type DescriptionOutcome, descriptionKind, runDescriptionCleanup } from '../attachment-description-kind.js';
import type { JobRunner } from '../attachment-job-kind.js';
import { AttachmentJobWorker } from '../attachment-job-worker.js';
import { describeSpoolRoot, ensureSpoolRoot, hasSpoolFile, spoolPathFor, workDirFor } from '../attachment-stt-spool.js';
import { groupMembers, killAllSpawned, openFileDb, spawnGroup, waitFor } from './transcription-test-kit.js';

/** 그림 설명 작업을 공용 일꾼으로 돌린다 (#1937 spec 21.3, 21.5, 16절 단계 9). 명령 대신 가짜 실행기를 쓴다 */
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Date.UTC(2026, 11, 22);
const OK: DescriptionOutcome = { ok: true, text: '파란 주전자가 탁자 위에 있습니다.', describer: 'fake#000000000000' };
const failed = (error: Extract<DescriptionOutcome, { ok: false }>['error']): DescriptionOutcome => ({ ok: false, error });
const UNAVAILABLE = failed('attachment_description_unavailable');
const UNCLEAN = failed('attachment_description_unclean');

let dir: string;
let root: string;
let db: Database.Database;
let clock: number;
let seq: number;
const workers: Array<AttachmentJobWorker<DescriptionJobRow, DescriptionOutcome>> = [];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'describe-worker-'));
  const file = path.join(dir, 'memory.db');
  root = describeSpoolRoot(file)!;
  db = await openFileDb(file);
  clock = START;
  seq = 0;
});

afterEach(async () => {
  for (const w of workers.splice(0)) await w.stop();
  killAllSpawned();
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed(): { jobId: string; memoryId: string } {
  seq += 1;
  const memoryId = createTestMemory(db, { content: `사진 기억 ${seq}` });
  const jobId = `photo${seq}`;
  insertDescriptionJob(db, { id: jobId, memoryId, createdAt: new Date(START + seq).toISOString() });
  ensureSpoolRoot(root);
  writeFileSync(spoolPathFor(root, jobId, 'jpg'), 'jpeg', { mode: 0o600 });
  clock = Math.max(clock, START + seq);
  return { jobId, memoryId };
}

/** answers 를 부를 때마다 작업별로 하나씩 낸다. 마지막 답은 되풀이한다 */
function runner(answers: Record<string, DescriptionOutcome[]>, script = 'true'): { started: string[]; runner: JobRunner<DescriptionJobRow, DescriptionOutcome> } {
  const started: string[] = [];
  return {
    started,
    runner: {
      start(job, paths) {
        const list = answers[job.id] ?? [OK];
        const outcome = list[Math.min(started.filter((id) => id === job.id).length, list.length - 1)]!;
        started.push(job.id);
        const group = spawnGroup(script, paths.workDir);
        return { pid: group.pid, outcome: group.exited.then(() => outcome) };
      },
    },
  };
}

function startWorker(run: JobRunner<DescriptionJobRow, DescriptionOutcome>): Array<[string, DescriptionOutcome]> {
  const results: Array<[string, DescriptionOutcome]> = [];
  const worker = new AttachmentJobWorker(db, descriptionKind, {
    runner: run,
    writeResult: (_db, job, outcome) => {
      results.push([job.id, outcome]);
      return outcome.ok;
    },
    now: () => clock,
    tickMs: 20,
    retryMs: 10,
    killGraceMs: 200,
  });
  workers.push(worker);
  worker.start();
  return results;
}

const read = (id: string) => descriptionLease.read(db, id);
const waiting = (id: string, unavailable: number) => () => {
  const row = read(id);
  return row?.state === 'queued' && row.unavailable === unavailable;
};
const settle = () => new Promise((r) => setTimeout(r, 120));

describe.skipIf(process.platform !== 'linux')('그림 설명 일꾼 (spec 21.3, 21.5)', () => {
  it('성공하면 결과를 쓰고 행과 사본과 작업 폴더를 지운다. 끝난 표지를 남기지 않는다', async () => {
    const { jobId } = seed();
    const results = startWorker(runner({}).runner);
    await waitFor(() => read(jobId) === null && !hasSpoolFile(root, jobId, 'jpg'), 8000, 'finished');
    expect(results).toEqual([[jobId, OK]]);
    expect(existsSync(workDirFor(root, jobId))).toBe(false);
  });

  it('75 는 결과를 쓰지 않고 사본을 남긴 채 기다렸다가 이어서 끝낸다', async () => {
    const { jobId } = seed();
    const fake = runner({ [jobId]: [UNAVAILABLE, UNAVAILABLE, OK] });
    const results = startWorker(fake.runner);
    await waitFor(waiting(jobId, 1), 8000, 'first wait');
    await waitFor(() => !existsSync(workDirFor(root, jobId)), 8000, 'work dir removed');
    expect(read(jobId)).toMatchObject({ next_attempt_at: clock + MINUTE, interrupts: 0, lease_owner: null, child: null });
    expect(hasSpoolFile(root, jobId, 'jpg')).toBe(true);
    await settle();
    expect(fake.started).toHaveLength(1);

    clock += MINUTE;
    await waitFor(waiting(jobId, 2), 8000, 'second wait');
    expect(read(jobId)!.next_attempt_at).toBe(clock + 2 * MINUTE);
    expect(results).toEqual([]);

    clock += 2 * MINUTE;
    await waitFor(() => read(jobId) === null, 8000, 'finished');
    expect(results).toEqual([[jobId, OK]]);
  });

  it('늘 75 인 그림이 먼저 만들어졌어도 다른 그림과 뒤에 온 그림이 끝난다', async () => {
    const stuck = seed().jobId;
    const other = seed().jobId;
    const fake = runner({ [stuck]: [UNAVAILABLE] });
    const results = startWorker(fake.runner);
    await waitFor(waiting(stuck, 1), 8000, 'stuck waits');
    expect(read(other)!.next_attempt_at).toBe(clock + MINUTE);
    clock += MINUTE;
    await waitFor(() => read(other) === null && waiting(stuck, 2)(), 8000, 'other done');
    expect(fake.started).toEqual([stuck, other, stuck]);
    const late = seed().jobId;
    clock += MINUTE;
    await waitFor(() => read(late) === null, 8000, 'late done');
    expect(results.map(([id]) => id)).toEqual([other, late]);
    expect(read(stuck)).not.toBeNull();
  });

  it('14일이 지난 작업도 한 번은 돌리고, 다시 75 면 실패로 끝낸다', async () => {
    const { jobId } = seed();
    clock = START + 20 * DAY;
    const fake = runner({ [jobId]: [UNAVAILABLE] });
    const results = startWorker(fake.runner);
    await waitFor(() => read(jobId) === null && !hasSpoolFile(root, jobId, 'jpg'), 8000, 'expired');
    expect(fake.started).toHaveLength(1);
    expect(results).toEqual([[jobId, UNAVAILABLE]]);
  });

  it('깨끗하지 않은 글은 바로 다시 돌리고 셋째에 실패로 끝낸다', async () => {
    const { jobId } = seed();
    const fake = runner({ [jobId]: [UNCLEAN, failed('attachment_conversion_timeout'), UNCLEAN] });
    const results = startWorker(fake.runner);
    await waitFor(() => read(jobId) === null, 8000, 'rejected');
    expect(fake.started).toHaveLength(3);
    expect(results).toEqual([[jobId, UNCLEAN]]);
  });

  it('띄우지 못하면 75 처럼 기다리고, 사본이 없으면 실패로 끝낸다', async () => {
    const { jobId } = seed();
    startWorker({
      start() {
        throw new Error('spawn failed');
      },
    });
    await waitFor(waiting(jobId, 1), 8000, 'waits');
    expect(hasSpoolFile(root, jobId, 'jpg')).toBe(true);
    await workers.splice(0)[0]!.stop();

    unlinkSync(spoolPathFor(root, jobId, 'jpg'));
    clock += MINUTE;
    const fake = runner({});
    const results = startWorker(fake.runner);
    await waitFor(() => read(jobId) === null, 8000, 'finished');
    expect(fake.started).toEqual([]);
    expect(results).toEqual([[jobId, failed('attachment_conversion_failed')]]);
  });

  it('도는 중 서버가 세 번 멈춘 작업은 띄우지 않고 interrupted 로 끝낸다. 75 는 이 횟수에 들지 않는다', async () => {
    const { jobId } = seed();
    db.prepare('UPDATE attachment_description_job SET interrupts = 3, unavailable = 9 WHERE id = ?').run(jobId);
    const fake = runner({});
    const results = startWorker(fake.runner);
    await waitFor(() => read(jobId) === null, 8000, 'interrupted');
    expect(fake.started).toEqual([]);
    expect(results).toEqual([[jobId, failed('attachment_description_interrupted')]]);
  });

  it('정상 종료는 자식을 끝내고 행과 사본을 남겨, 다음 일꾼이 이어서 끝낸다', async () => {
    const { jobId } = seed();
    startWorker(runner({}, 'sleep 30').runner);
    await waitFor(() => !!read(jobId)?.child, 8000, 'running');
    const pid = (JSON.parse(read(jobId)!.child!) as { pid: number }).pid;
    await workers.splice(0)[0]!.stop();
    expect(read(jobId)).toMatchObject({ state: 'queued', interrupts: 1 });
    await waitFor(() => groupMembers(pid).length === 0, 8000, 'child gone');
    expect(hasSpoolFile(root, jobId, 'jpg')).toBe(true);

    const results = startWorker(runner({}).runner);
    await waitFor(() => read(jobId) === null, 8000, 'finished');
    expect(results).toEqual([[jobId, OK]]);
  });

  it('도는 중에 기억을 지우면 결과를 쓰지 않고 자식, 행, 사본을 없앤다', async () => {
    const { jobId, memoryId } = seed();
    const results = startWorker(runner({}, 'sleep 30').runner);
    await waitFor(() => !!read(jobId)?.child, 8000, 'running');
    const pid = (JSON.parse(read(jobId)!.child!) as { pid: number }).pid;
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });
    await waitFor(() => read(jobId) === null && !hasSpoolFile(root, jobId, 'jpg'), 8000, 'cleaned');
    await waitFor(() => groupMembers(pid).length === 0, 8000, 'child gone');
    expect(results).toEqual([]);
  });

  it('명령이 75 로 끝나기 전에 기억을 지웠으면 대기열로 되돌리지 않고 행과 사본을 없앤다', async () => {
    const { jobId, memoryId } = seed();
    const fake = runner({ [jobId]: [UNAVAILABLE] }, 'sleep 0.3');
    const results = startWorker(fake.runner);
    await waitFor(() => !!read(jobId)?.child, 8000, 'running');
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });
    await waitFor(() => read(jobId) === null && !hasSpoolFile(root, jobId, 'jpg'), 8000, 'cleaned');
    expect(fake.started).toHaveLength(1);
    expect(results).toEqual([]);
  });
});

describe('그림 설명 정리', () => {
  it('며칠 기다린 사본과 다른 DB 의 사본은 남기고, 행 없는 사본은 10분 뒤에 지운다', () => {
    const { jobId } = seed();
    const put = (at: string, ageMs: number): string => {
      writeFileSync(at, 'jpeg');
      const time = (Date.now() - ageMs) / 1000;
      utimesSync(at, time, time);
      return at;
    };
    const waitingCopy = put(spoolPathFor(root, jobId, 'jpg'), 13 * DAY);
    const orphan = put(spoolPathFor(root, 'orphan', 'jpg'), 11 * MINUTE);
    const fresh = put(spoolPathFor(root, 'fresh', 'jpg'), 9 * MINUTE);
    const otherRoot = describeSpoolRoot(path.join(dir, 'other.db'))!;
    ensureSpoolRoot(otherRoot);
    const otherCopy = put(spoolPathFor(otherRoot, 'elsewhere', 'jpg'), 13 * DAY);

    runDescriptionCleanup(db);

    expect([waitingCopy, orphan, fresh, otherCopy].map((p) => existsSync(p))).toEqual([true, false, true, true]);
  });

  it('작업 표가 없는 옛 DB 에서도 던지지 않는다', () => {
    db.exec('DROP TRIGGER trg_attachment_description_job_soft_delete; DROP TRIGGER trg_attachment_description_job_hard_delete; DROP TABLE attachment_description_job;');
    expect(() => runDescriptionCleanup(db)).not.toThrow();
  });

  it('사본 폴더를 남이 쓸 수 있으면 취소된 행을 남겨 다음 정리가 다시 본다', () => {
    const { jobId, memoryId } = seed();
    chmodSync(path.dirname(root), 0o777);
    softDeleteMemoryItem(db, memoryId, { reason: 'test', policy: 'test' });
    runDescriptionCleanup(db);
    expect(read(jobId)?.state).toBe('cancelled');
    chmodSync(path.dirname(root), 0o700);
    runDescriptionCleanup(db);
    expect(read(jobId)).toBeNull();
    expect(hasSpoolFile(root, jobId, 'jpg')).toBe(false);
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });
});
