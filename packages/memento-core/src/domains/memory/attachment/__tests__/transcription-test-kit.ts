/* eslint-disable security/detect-non-literal-fs-filename -- 시험 임시 폴더와 /proc 만 읽고 쓴다. */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applySchema } from '../../../../infrastructure/database/sqlite/apply-schema.js';
import { configureSqliteSession } from '../../../../infrastructure/database/sqlite/init-sqlite-session.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { parseProcStat } from '../attachment-proc.js';
import { ensureSpoolRoot, spoolPathFor } from '../attachment-stt-spool.js';
import { insertTranscriptionJob, type SpoolExt } from '../attachment-transcription-job.js';
import type { TranscriptionOutcome, TranscriptionRunner } from '../attachment-transcription-worker.js';

export interface SpawnedGroup {
  pid: number;
  exited: Promise<number | null>;
}

const spawned = new Set<number>();

/** 시험용 자식 묶음(detached 라 pgid = pid). 손자를 두려면 'sleep 30 & sleep 30' 처럼 쓴다 */
export function spawnGroup(script: string, cwd?: string): SpawnedGroup {
  const child = spawn('sh', ['-c', script], { detached: true, stdio: 'ignore', cwd });
  const pid = child.pid!;
  spawned.add(pid);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { pid, exited };
}

export function killAllSpawned(): void {
  for (const pid of spawned) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // 이미 끝난 묶음
    }
  }
  spawned.clear();
}

/** pgid 가 그 값인 살아 있는 프로세스(좀비 뺌) */
export function groupMembers(pgid: number): number[] {
  const out: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const st = parseProcStat(readFileSync(`/proc/${name}/stat`, 'utf8'));
      if (st && st.pgid === pgid && st.state !== 'Z') out.push(Number(name));
    } catch {
      // 읽는 사이 끝난 프로세스
    }
  }
  return out;
}

export async function waitFor(cond: () => boolean, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export async function openFileDb(file: string): Promise<Database.Database> {
  const db = new Database(file);
  await configureSqliteSession(db);
  applySchema(db);
  return db;
}

let seq = 0;

/** 기억 하나와 그 받아쓰기 작업(queued) 하나. 사본 파일도 쓴다(spool=false 면 쓰지 않음) */
export function seedJob(
  db: Database.Database,
  spoolRoot: string,
  opts: { spool?: boolean; ext?: SpoolExt; createdAt?: string } = {},
): { jobId: string; memoryId: string } {
  seq += 1;
  const memoryId = createTestMemory(db, { content: `소리 기억 ${seq}` });
  const jobId = `job${seq}${Math.random().toString(36).slice(2, 8)}`;
  const ext = opts.ext ?? 'wav';
  insertTranscriptionJob(db, {
    id: jobId,
    memoryId,
    sha256: 'a'.repeat(64),
    spoolExt: ext,
    sizeBytes: 4,
    durationMs: 1000,
    textBudget: 15000,
    createdAt: opts.createdAt ?? new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  });
  if (opts.spool !== false) {
    ensureSpoolRoot(spoolRoot);
    writeFileSync(spoolPathFor(spoolRoot, jobId, ext), 'RIFF', { mode: 0o600 });
  }
  return { jobId, memoryId };
}

export interface FakeRunner {
  runner: TranscriptionRunner;
  started: string[];
  pids: number[];
  /** 동시에 돈 자식 수의 최댓값 */
  maxConcurrent: () => number;
}

/** 진짜 자식 묶음을 띄우고 우두머리가 끝나면 결과를 낸다(0 이면 성공) */
export function fakeRunner(script = 'sleep 0.3'): FakeRunner {
  const started: string[] = [];
  const pids: number[] = [];
  let running = 0;
  let max = 0;
  const runner: TranscriptionRunner = {
    start(job, paths) {
      started.push(job.id);
      const g = spawnGroup(script, paths.workDir);
      pids.push(g.pid);
      running += 1;
      max = Math.max(max, running);
      const outcome = g.exited.then((code): TranscriptionOutcome => {
        running -= 1;
        return code === 0
          ? { ok: true, text: '받아쓴 글', converter: 'stt:fake#000000000000' }
          : { ok: false, error: 'attachment_conversion_failed' };
      });
      return { pid: g.pid, outcome };
    },
  };
  return { runner, started, pids, maxConcurrent: () => max };
}

export function spoolRootOf(dbFile: string): string {
  return path.join(path.dirname(dbFile), 'tmp', 'stt-spool');
}
