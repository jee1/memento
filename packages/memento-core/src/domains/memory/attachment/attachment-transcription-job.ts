/**
 * 받아쓰기 작업 행과 그 저장소 (#1937 단계 4, spec 19.2, 19.3).
 * fs 와 자식 프로세스를 쓰지 않는 SQL 모듈이라 꺼진 설치도 정적으로 불러도 된다. 함수는 모두 동기이고 트랜잭션을 열지 않는다.
 * remember(PR 2)는 자기 쓰기 트랜잭션 안에서, 일꾼은 쓰기 규칙(attachment-transcription-worker.ts)의 트랜잭션 안에서 부른다.
 * 소리 sha256 은 attachment_transcription_audio 에만 있다. 작업 행을 고쳐 쓰는 문장은 그 표를 건드리지 않는다.
 * sha256 행은 secure_delete 구간 안에서 넣고(insertTranscriptionJob) 지운다(deleteJob). 그 밖에 지우는 곳은 영구 삭제 트리거뿐이다(spec 7절, 19.2).
 */
import type Database from 'better-sqlite3';
import type { OriginAudioAttachment } from './attachment-body.js';
import { withSecureDelete } from '../../../infrastructure/database/sqlite/secure-delete-section.js';
import { supersedeByActiveTargetSql } from '../../../shared/utils/memory-filter-sql.js';
import { AttachmentError, type TranscriptionErrorCode } from './attachment-errors.js';

export type TranscriptionJobState = 'queued' | 'running' | 'done' | 'cancelled';
export const SPOOL_EXTENSIONS = ['wav', 'flac', 'ogg', 'mp3', 'm4a'] as const;
export type SpoolExt = (typeof SPOOL_EXTENSIONS)[number];

/** queued 와 running 을 합친 상한(19.4). 사본 디스크 최대 10 × 200MB */
export const TRANSCRIPTION_QUEUE_LIMIT = 10;
/** 점유 횟수 상한. 넘은 행은 띄우지 않고 attachment_transcription_interrupted 로 끝낸다 */
export const TRANSCRIPTION_MAX_ATTEMPTS = 3;
export const TRANSCRIPTION_LEASE_MS = 120_000;
export const TRANSCRIPTION_RENEW_MS = 30_000;

/** 같은 boot, 같은 pid 네임스페이스 안에서 pid 와 시작 표시(/proc/<pid>/stat 의 starttime)가 프로세스 하나를 가리킨다 */
export interface ProcessMark {
  bootId: string;
  pidNs: string;
  pid: number;
  /** 읽지 못했으면 빈 값. 빈 값은 어느 시작 표시와도 다르다 */
  startTime: string;
}

export interface TranscriptionJobRow {
  id: string;
  memory_id: string;
  state: TranscriptionJobState;
  spool_ext: SpoolExt;
  size_bytes: number;
  duration_ms: number;
  text_budget: number;
  attempts: number;
  /** ProcessMark JSON */
  lease_owner: string | null;
  /** epoch ms */
  lease_until: number | null;
  /** ProcessMark JSON. 프로세스 묶음 우두머리 */
  child: string | null;
  created_at: string;
  started_at: string | null;
}

export function formatProcessMark(mark: ProcessMark): string {
  return JSON.stringify({ bootId: mark.bootId, pidNs: mark.pidNs, pid: mark.pid, startTime: mark.startTime });
}

/** 깨졌거나 손으로 고친 값은 null. 부르는 쪽은 null 을 「주인 없음」 으로 본다 */
export function parseProcessMark(text: string | null | undefined): ProcessMark | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<ProcessMark>;
    if (typeof v.bootId !== 'string' || typeof v.pidNs !== 'string' || typeof v.startTime !== 'string') return null;
    if (typeof v.pid !== 'number' || !Number.isInteger(v.pid) || v.pid <= 1) return null;
    return { bootId: v.bootId, pidNs: v.pidNs, pid: v.pid, startTime: v.startTime };
  } catch {
    return null;
  }
}

function countActiveJobs(db: Database.Database): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM attachment_transcription_job WHERE state IN ('queued', 'running')`).get() as { n: number }).n;
}

/** 대기열이 차 있으면 attachment_busy. 사본을 뜨기 전에 한 번, 넣는 트랜잭션 안에서 다시 부른다(19.2) */
export function assertQueueRoom(db: Database.Database): void {
  if (countActiveJobs(db) >= TRANSCRIPTION_QUEUE_LIMIT) throw new AttachmentError('attachment_busy');
}

export interface SameAudioKey {
  sha256: string;
  ownerId: string | null;
  projectId: string | null;
}

export interface SameAudioHit {
  memoryId: string;
  /** 그 작업 행의 상태(queued, running 은 받아쓰는 중, done 은 같은 소리 표지) */
  state: 'queued' | 'running' | 'done';
  type: string;
  privacyScope: string;
}

/** 서버가 받아쓴 글 앞에 두는 머리(19.1). 표지가 가리키는 기억이 받아쓴 글을 품는지 본다 */
const TRANSCRIBED_HEAD = '받아쓰기(stt:';

/**
 * 같은 owner, 같은 프로젝트의 살아 있는 기억에 같은 소리가 받아쓰는 중이거나 받아쓴 글로 있으면 그 기억(19.1 규칙 2).
 * 후보는 sha256 표에서 고르고(색인 없이 훑는다) 돌려주기 전에 기억을 확인한다. JSON 이 깨진 origin_source 는 json_each 인자 안에서
 * 걸러 평가 순서와 상관없이 오류를 내지 않는다. 확인에서 어긋난 done 표지는 cancelled 로 바꿔 정리에 맡긴다
 * (쓰기라 트랜잭션 안에서 부른다. 남의 트랜잭션이라 sha256 행을 여기서 지우지 않는다).
 */
export function findSameAudio(db: Database.Database, key: SameAudioKey): SameAudioHit | null {
  const candidates = db
    .prepare(
      `SELECT j.id, j.memory_id, j.state FROM attachment_transcription_audio a JOIN attachment_transcription_job j ON j.id = a.job_id
        WHERE a.sha256 = ? AND j.state IN ('queued', 'running', 'done') ORDER BY j.created_at, j.id`,
    )
    .all(key.sha256) as Array<{ id: string; memory_id: string; state: SameAudioHit['state'] }>;
  if (candidates.length === 0) return null;
  const check = db.prepare(`
    SELECT m.type AS type, m.privacy_scope AS privacy_scope,
           EXISTS (
             SELECT 1 FROM json_each(CASE WHEN json_valid(m.origin_source) THEN m.origin_source ELSE '{}' END, '$.attachments') a
              WHERE json_extract(a.value, '$.kind') = 'audio'
                AND json_extract(a.value, '$.sha256') = ?
                AND json_extract(a.value, '$.transcription') = ?
           ) AS has_entry,
           instr(m.content, ?) > 0 AS has_text
      FROM memory_item m
     WHERE m.id = ? AND m.owner_id IS ? AND m.project_id IS ?
       AND COALESCE(m.is_deleted, 0) = 0 AND NOT ${supersedeByActiveTargetSql('m')}`);
  const dropMarker = db.prepare(`UPDATE attachment_transcription_job SET state = 'cancelled' WHERE id = ? AND state = 'done'`);
  for (const c of candidates) {
    const expected = c.state === 'done' ? 'done' : 'queued';
    const row = check.get(key.sha256, expected, TRANSCRIBED_HEAD, c.memory_id, key.ownerId, key.projectId) as
      | { type: string; privacy_scope: string; has_entry: number; has_text: number }
      | undefined;
    // 다른 owner, 다른 프로젝트, 지웠거나 대체된 기억은 건너뛴다. 남의 표지는 지우지 않는다(그 owner 의 다음 확인이 맡는다)
    if (!row) continue;
    const valid = row.has_entry === 1 && (c.state !== 'done' || row.has_text === 1);
    if (valid) return { memoryId: c.memory_id, state: c.state, type: row.type, privacyScope: row.privacy_scope };
    if (c.state === 'done') dropMarker.run(c.id);
  }
  return null;
}

export interface NewTranscriptionJob {
  id: string;
  memoryId: string;
  sha256: string;
  spoolExt: SpoolExt;
  sizeBytes: number;
  durationMs: number;
  textBudget: number;
  createdAt: string;
}

/** remember 가 기억 행을 쓰는 트랜잭션 안에서 부른다. 대기열 상한은 여기서 다시 본다 */
export function insertTranscriptionJob(db: Database.Database, job: NewTranscriptionJob): void {
  assertQueueRoom(db);
  db.prepare(
    `INSERT INTO attachment_transcription_job (id, memory_id, state, spool_ext, size_bytes, duration_ms, text_budget, created_at)
     VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)`,
  ).run(job.id, job.memoryId, job.spoolExt, job.sizeBytes, job.durationMs, job.textBudget, job.createdAt);
  // 넣다가 쪽이 갈라지면 옮겨진 다른 행의 옛 칸이 남는다. 구간 안에서 넣어 그 칸도 0 으로 쓴다
  withSecureDelete(db, () => db.prepare(`INSERT INTO attachment_transcription_audio (job_id, sha256) VALUES (?, ?)`).run(job.id, job.sha256));
}

export function readJob(db: Database.Database, id: string): TranscriptionJobRow | null {
  return (db.prepare(`SELECT * FROM attachment_transcription_job WHERE id = ?`).get(id) as TranscriptionJobRow | undefined) ?? null;
}

/**
 * DB 전체에서 하나만 돌게 한 문장으로 점유한다(19.2). 돌고 있는 행이 있거나, 취소된 행의 자식이 아직 남았으면 잡지 않는다.
 * 그래서 stdio 서버가 여럿 떠도 받아쓰기 자식은 기계 전체에 하나다
 */
export function claimNextJob(
  db: Database.Database,
  ownerJson: string,
  nowMs: number,
  leaseMs = TRANSCRIPTION_LEASE_MS,
): TranscriptionJobRow | null {
  const row = db
    .prepare(
      `UPDATE attachment_transcription_job SET state = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, started_at = ?
        WHERE id = (SELECT id FROM attachment_transcription_job WHERE state = 'queued' ORDER BY created_at, id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM attachment_transcription_job WHERE state = 'running' OR (state = 'cancelled' AND child IS NOT NULL))
        RETURNING *`,
    )
    .get(ownerJson, nowMs + leaseMs, new Date(nowMs).toISOString()) as TranscriptionJobRow | undefined;
  return row ?? null;
}

/** 0 이면 그 행은 이제 자기 것이 아니다(취소, 정리로 지워짐, 다른 프로세스가 되찾음) */
export function renewLease(db: Database.Database, id: string, ownerJson: string, nowMs: number, leaseMs = TRANSCRIPTION_LEASE_MS): number {
  return db
    .prepare(`UPDATE attachment_transcription_job SET lease_until = ? WHERE id = ? AND lease_owner = ? AND state = 'running'`)
    .run(nowMs + leaseMs, id, ownerJson).changes;
}

export function recordChild(db: Database.Database, id: string, ownerJson: string, childJson: string): number {
  return db
    .prepare(`UPDATE attachment_transcription_job SET child = ? WHERE id = ? AND lease_owner = ? AND state = 'running'`)
    .run(childJson, id, ownerJson).changes;
}

/**
 * running 을 queued 로 되돌린다. 읽어 둔 주인 칸 그대로일 때만(되찾기, 정상 종료). 주인 칸이 비었거나 깨진 행도 되찾기가 되돌린다.
 * 정상 종료는 child 를 남겨 다음 점유가 끝내게 하고, 되찾기는 자식을 끝낸 뒤 비운다
 */
export function requeueJob(db: Database.Database, id: string, expectedOwnerJson: string | null, keepChild: boolean): number {
  return db
    .prepare(
      `UPDATE attachment_transcription_job SET state = 'queued', lease_owner = NULL, lease_until = NULL${keepChild ? '' : ', child = NULL'}
        WHERE id = ? AND state = 'running' AND lease_owner IS ?`,
    )
    .run(id, expectedOwnerJson).changes;
}

/** 성공한 끝내기: 같은 소리 표지로 남긴다. 점유와 자식 칸을 비운다 */
export function markJobDone(db: Database.Database, id: string, ownerJson: string): number {
  return db
    .prepare(
      `UPDATE attachment_transcription_job SET state = 'done', lease_owner = NULL, lease_until = NULL, child = NULL
        WHERE id = ? AND state = 'running' AND lease_owner = ?`,
    )
    .run(id, ownerJson).changes;
}

/** 작업 행과 그 sha256 행을 지운다. 지운 칸을 0 으로 쓰게 secure_delete 구간 안에서 지운다(연결 설정은 되돌린다) */
export function deleteJob(db: Database.Database, id: string): void {
  withSecureDelete(db, () => {
    db.prepare(`DELETE FROM attachment_transcription_audio WHERE job_id = ?`).run(id);
    db.prepare(`DELETE FROM attachment_transcription_job WHERE id = ?`).run(id);
  });
}

export function listExpiredRunning(db: Database.Database, nowMs: number): TranscriptionJobRow[] {
  return db
    .prepare(`SELECT * FROM attachment_transcription_job WHERE state = 'running' AND (lease_until IS NULL OR lease_until < ?) ORDER BY created_at, id`)
    .all(nowMs) as TranscriptionJobRow[];
}

export function listCancelled(db: Database.Database): TranscriptionJobRow[] {
  return db.prepare(`SELECT * FROM attachment_transcription_job WHERE state = 'cancelled' ORDER BY created_at, id`).all() as TranscriptionJobRow[];
}

/** 사본 이름(작업 id)마다 행 상태. 정리가 남길 사본과 지울 사본을 가른다 */
export function jobStatesById(db: Database.Database): Map<string, TranscriptionJobState> {
  const rows = db.prepare(`SELECT id, state FROM attachment_transcription_job`).all() as Array<{ id: string; state: TranscriptionJobState }>;
  return new Map(rows.map((r) => [r.id, r.state]));
}

/** 조회(9.2)용: 기억 id 마다 소리 sha256 별 작업 행 상태. 지운 기억의 행(cancelled)은 걸리지 않는다. 행이 없으면 상태 계산이 cancelled 로 본다 */
export function transcriptionJobStatesFor(
  db: Database.Database,
  memoryIds: readonly string[],
): Map<string, Map<string, TranscriptionJobState>> {
  const out = new Map<string, Map<string, TranscriptionJobState>>();
  if (memoryIds.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT j.memory_id, a.sha256, j.state FROM attachment_transcription_job j JOIN attachment_transcription_audio a ON a.job_id = j.id
        WHERE j.memory_id IN (SELECT value FROM json_each(?)) AND j.state <> 'cancelled'`,
    )
    .all(JSON.stringify(memoryIds)) as Array<{ memory_id: string; sha256: string; state: TranscriptionJobState }>;
  for (const r of rows) {
    let bySha = out.get(r.memory_id);
    if (!bySha) out.set(r.memory_id, (bySha = new Map()));
    bySha.set(r.sha256, r.state);
  }
  return out;
}

export type TranscriptionStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** origin_source 소리 항목의 받아쓰기 기록 */
export type OriginTranscription = Pick<OriginAudioAttachment, 'transcription' | 'transcription_error'>;

/**
 * 호출자에게 보일 받아쓰기 상태(19.3). 작업 행이 있으면 그 상태, 없으면 origin_source 값.
 * origin_source 가 queued 인데 행이 없으면 작업이 없어진 것이라 cancelled(지웠다 되살림, JSONL 가져오기, 옛 백업)
 */
export function transcriptionStatusOf(
  origin: OriginTranscription,
  jobState?: TranscriptionJobState,
): { state: TranscriptionStatus; error?: TranscriptionErrorCode } {
  if (jobState) return { state: jobState };
  if (origin.transcription === 'failed') {
    return origin.transcription_error ? { state: 'failed', error: origin.transcription_error } : { state: 'failed' };
  }
  return { state: origin.transcription === 'done' ? 'done' : 'cancelled' };
}
