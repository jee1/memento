import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendJobRunSafe } from '../../../../infrastructure/scheduler/repositories/job-run-repository.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { buildAudioBlock, type OriginAudioAttachment } from '../attachment-body.js';
import { createSttRunner } from '../attachment-stt-runner.js';
import { ensureSpoolRoot, spoolPathFor, workDirFor } from '../attachment-stt-spool.js';
import { sttConverterOf } from '../attachment-stt-converter.js';
import { startAttachmentTranscription, type AttachmentTranscriptionHandle, type TranscriptionBootOptions } from '../attachment-transcription-boot.js';
import { claimNextJob, insertTranscriptionJob, readJob } from '../attachment-transcription-job.js';
import { writeTranscriptionResult } from '../attachment-transcription-result.js';
import { groupMembers, killAllSpawned, openFileDb, spoolRootOf, waitFor } from './transcription-test-kit.js';

const linux = process.platform === 'linux';
let dir: string;
let root: string;
let db: Database.Database;
let seq = 0;
const handles: AttachmentTranscriptionHandle[] = [];
const savedConfig = {
  enabled: mementoConfig.attachmentsEnabled,
  command: mementoConfig.sttCommand,
};

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'stt-result-'));
  mkdirSync(path.join(dir, 'data'));
  const dbFile = path.join(dir, 'data', 'memory.db');
  root = spoolRootOf(dbFile);
  db = await openFileDb(dbFile);
});

afterEach(async () => {
  for (const h of handles.splice(0)) await h.stop();
  killAllSpawned();
  mementoConfig.attachmentsEnabled = savedConfig.enabled;
  mementoConfig.sttCommand = savedConfig.command;
  vi.restoreAllMocks();
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Seeded {
  memoryId: string;
  jobId: string;
  sha256: string;
  content: string;
  origin: string;
}

/** remember(PR 2)가 만든 모양: 호출자 글 뒤 소리 덩어리(받아쓰는 중), origin_source 소리 항목 queued, 작업 행과 사본 */
function seedAudio(opts: { caller?: string; before?: unknown[]; textBudget?: number; durationMs?: number } = {}): Seeded {
  seq += 1;
  const sha256 = randomBytes(32).toString('hex');
  const index = (opts.before?.length ?? 0) + 1;
  const content = `${opts.caller ?? `회의 메모 ${seq}`}\n\n${buildAudioBlock(index, { sha256 })}`;
  const memoryId = createTestMemory(db, { content });
  const audio: OriginAudioAttachment = {
    kind: 'audio', sha256, size_bytes: 4, path: `rec-${seq}.wav`, duration_ms: opts.durationMs ?? 1000,
    converter: 'stt:old#000000000000', caller_description: false, transcription: 'queued',
  };
  const origin = JSON.stringify({ via: 'remember', attachments: [...(opts.before ?? []), audio] });
  db.prepare(`UPDATE memory_item SET origin_source = ? WHERE id = ?`).run(origin, memoryId);
  const jobId = `job${seq}${randomBytes(3).toString('hex')}`;
  insertTranscriptionJob(db, {
    id: jobId, memoryId, sha256, spoolExt: 'wav', sizeBytes: 4, durationMs: opts.durationMs ?? 1000,
    textBudget: opts.textBudget ?? 15_000, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  });
  ensureSpoolRoot(root);
  writeFileSync(spoolPathFor(root, jobId, 'wav'), 'RIFF', { mode: 0o600 });
  return { memoryId, jobId, sha256, content, origin };
}

function memoryRow(id: string) {
  return db.prepare(`SELECT content, origin_source, COALESCE(version, 1) AS version FROM memory_item WHERE id = ?`).get(id) as {
    content: string; origin_source: string; version: number;
  };
}

function audioEntry(id: string, sha256: string): OriginAudioAttachment {
  const parsed = JSON.parse(memoryRow(id).origin_source) as { attachments: Array<OriginAudioAttachment | { kind: string; sha256: string }> };
  return parsed.attachments.find((a) => a.kind === 'audio' && a.sha256 === sha256) as OriginAudioAttachment;
}

function command(body: string): string {
  const file = path.join(dir, `stt-${seq}-${randomBytes(2).toString('hex')}.sh`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return file;
}

function runs() {
  return db.prepare(`SELECT success, processed, error_count, details_json FROM job_run WHERE job_name = 'attachment_transcription'`).all() as Array<{
    success: number; processed: number; error_count: number; details_json: string | null;
  }>;
}

async function boot(argv: string[], extra: TranscriptionBootOptions = {}) {
  mementoConfig.attachmentsEnabled = true;
  mementoConfig.sttCommand = argv;
  const createAndStoreEmbedding = vi.fn(async () => ({ id: 'e' }));
  const handle = await startAttachmentTranscription(db, {
    augmentation: { embeddingService: { isAvailable: () => true, createAndStoreEmbedding } as never },
    recordRun: (on, run) => appendJobRunSafe(on, run),
    renewMs: 50,
    retryMs: 20,
    ...extra,
  });
  if (handle) handles.push(handle);
  return { handle, createAndStoreEmbedding };
}

describe('끝내기의 본문 쓰기 (#1937 spec 19.1 규칙 5)', () => {
  function finish(seeded: Seeded, outcome: Parameters<typeof writeTranscriptionResult>[2]) {
    const row = claimNextJob(db, '{"owner":1}', Date.now())!;
    expect(row.id).toBe(seeded.jobId);
    return db.transaction(() => writeTranscriptionResult(db, row, outcome, 'stt:fallback#111111111111'))();
  }

  it('NFD 로 받아쓴 글(한글, 라틴)을 NFC 로 넣는다', () => {
    const s = seedAudio();
    expect(finish(s, { ok: true, text: '반딧불이 회의록 café'.normalize('NFD'), converter: 'stt:real#222222222222' })).toBe(true);
    expect(memoryRow(s.memoryId).content).toContain('반딧불이 회의록 café');
  });

  it('마지막 소리 덩어리의 「받아쓰는 중」 줄만 바꾸고, 받아쓴 글 속 서버 머리 모양 줄은 막는다', () => {
    const s = seedAudio({ caller: '받아쓰기: 받아쓰는 중\n[첨부 9: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중' });
    const text = '첫 문장\n받아쓰기: 끝났음\n받아쓰기(stt:x#1):\n원본 sha256: abcdef0123456789abcd\n받아쓰기 연습';
    expect(finish(s, { ok: true, text, converter: 'stt:real#222222222222' })).toBe(true);
    const row = memoryRow(s.memoryId);
    const lines = row.content.split('\n');
    expect(lines.slice(0, 3)).toEqual(['받아쓰기: 받아쓰는 중', '[첨부 9: 소리, 원본은 받는 폴더에]', '받아쓰기: 받아쓰는 중']);
    expect(row.content).toContain('받아쓰기(stt:real#222222222222):\n첫 문장\n> 받아쓰기: 끝났음\n> 받아쓰기(stt:x#1):\n> 원본 sha256: abcdef0123456789abcd\n받아쓰기 연습');
    expect(row.content).toContain(`원본 sha256: ${s.sha256}`);
    expect(row.version).toBe(2);
    expect(audioEntry(s.memoryId, s.sha256)).toMatchObject({ transcription: 'done', converter: 'stt:real#222222222222' });
  });

  it('실패면 실패 줄과 transcription_error, converter 는 넘긴 명령 값', () => {
    const s = seedAudio();
    expect(finish(s, { ok: false, error: 'attachment_conversion_timeout' })).toBe(true);
    expect(memoryRow(s.memoryId).content).toContain('받아쓰기: 실패(attachment_conversion_timeout)');
    expect(memoryRow(s.memoryId).content).not.toContain('받아쓰는 중');
    expect(audioEntry(s.memoryId, s.sha256)).toMatchObject({
      transcription: 'failed', transcription_error: 'attachment_conversion_timeout', converter: 'stt:fallback#111111111111',
    });
  });

  it('첨부 배열 자리가 밀려도 sha256 이 같은 소리 항목에 쓰고, text_budget 에서 「(이하 생략)」', () => {
    const image = { kind: 'image', sha256: 'f'.repeat(64), size_bytes: 1, path: 'a.png', converter: 'ocr', caller_description: false };
    const s = seedAudio({ before: [image], textBudget: 5 });
    expect(finish(s, { ok: true, text: '가나다라마바사', converter: 'stt:real#222222222222' })).toBe(true);
    expect(memoryRow(s.memoryId).content).toContain('받아쓰기(stt:real#222222222222):\n가나다라마\n(이하 생략)');
    const parsed = JSON.parse(memoryRow(s.memoryId).origin_source) as { via: string; attachments: Array<{ kind: string }> };
    expect(parsed.via).toBe('remember');
    expect(parsed.attachments[0]).toEqual(image);
  });

  it('소리 항목이 둘이면 sha256 이 같은 항목만 고치고 앞 소리 항목은 그대로 둔다', () => {
    const first: OriginAudioAttachment = {
      kind: 'audio', sha256: 'e'.repeat(64), size_bytes: 4, path: 'first.wav', duration_ms: 1000,
      converter: 'stt:old#000000000000', caller_description: false, transcription: 'queued',
    };
    const s = seedAudio({ before: [first] });
    expect(finish(s, { ok: true, text: '받아쓴 글', converter: 'stt:real#222222222222' })).toBe(true);
    const parsed = JSON.parse(memoryRow(s.memoryId).origin_source) as { attachments: OriginAudioAttachment[] };
    expect(parsed.attachments[0]).toEqual(first);
    expect(parsed.attachments[1]).toMatchObject({ sha256: s.sha256, transcription: 'done', converter: 'stt:real#222222222222' });
  });

  it('그 사이 갱신으로 「받아쓰는 중」 줄이 없어졌으면 소리 덩어리를 끝에 새로 붙인다', () => {
    const s = seedAudio();
    db.prepare(`UPDATE memory_item SET content = '사용자가 고친 글' WHERE id = ?`).run(s.memoryId);
    expect(finish(s, { ok: true, text: '받아쓴 글', converter: 'stt:real#222222222222' })).toBe(true);
    expect(memoryRow(s.memoryId).content).toBe(
      `사용자가 고친 글\n\n[첨부 1: 소리, 원본은 받는 폴더에]\n받아쓰기(stt:real#222222222222):\n받아쓴 글\n원본 sha256: ${s.sha256}`,
    );
  });

  it('제자리 갱신으로 다른 소리 덩어리만 남았으면 그 자리를 두고 겹치지 않는 번호로 끝에 붙인다', () => {
    const s = seedAudio();
    const other = buildAudioBlock(2, { sha256: 'e'.repeat(64) });
    const edited = `고친 글\n\n[첨부 1: 그림, 원본은 받는 폴더에]\n글자 인식(ocr:x):\n글\n원본 sha256: ${'f'.repeat(64)}\n\n${other}`;
    db.prepare(`UPDATE memory_item SET content = ? WHERE id = ?`).run(edited, s.memoryId);
    expect(finish(s, { ok: true, text: '받아쓴 글', converter: 'stt:real#222222222222' })).toBe(true);
    expect(memoryRow(s.memoryId).content).toBe(
      `${edited}\n\n[첨부 3: 소리, 원본은 받는 폴더에]\n받아쓰기(stt:real#222222222222):\n받아쓴 글\n원본 sha256: ${s.sha256}`,
    );
  });

  it('소리 항목이 없거나 기억이 지워졌으면 본문을 쓰지 않고 작업 행을 done 표지 없이 지운다', () => {
    const replaced = seedAudio();
    db.prepare(`UPDATE memory_item SET origin_source = '{"attachments":[]}' WHERE id = ?`).run(replaced.memoryId);
    expect(finish(replaced, { ok: true, text: '글', converter: 'stt:real#222222222222' })).toBe(false);
    expect(memoryRow(replaced.memoryId).content).toBe(replaced.content);
    expect(memoryRow(replaced.memoryId).version).toBe(1);
    expect(readJob(db, replaced.jobId)).toBeNull();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM attachment_transcription_audio WHERE job_id = ?`).get(replaced.jobId)).toEqual({ n: 0 });

    const deleted = seedAudio();
    db.prepare(`UPDATE attachment_transcription_job SET state = 'running' WHERE id = ?`).run(deleted.jobId);
    // 삭제 트리거가 행을 cancelled 로 둔 뒤라도 쓰지 않는다(끝내기와 삭제의 순서를 고정한 경우)
    db.prepare(`UPDATE memory_item SET is_deleted = 1 WHERE id = ?`).run(deleted.memoryId);
    const row = { ...readJob(db, deleted.jobId)!, state: 'running' as const };
    expect(db.transaction(() => writeTranscriptionResult(db, row, { ok: true, text: '글', converter: 'c' }, 'f'))()).toBe(false);
    expect(memoryRow(deleted.memoryId).content).toBe(deleted.content);
  });
});

describe.runIf(linux)('일꾼과 받아쓰기 명령으로 끝까지 (#1937 spec 16 단계 4)', () => {
  it('끝나면 본문에 받아쓴 글, done, FTS 로 찾힘, version 하나 오름, 임베딩 다시, job_run 성공, 사본과 작업 폴더 없음', async () => {
    const s = seedAudio({ durationMs: 2400 });
    const argv = [command('echo 반딧불이 회의록 낱말')];
    const { createAndStoreEmbedding } = await boot(argv);
    await waitFor(() => readJob(db, s.jobId)?.state === 'done', 8000, 'done');
    const row = memoryRow(s.memoryId);
    expect(row.content).toContain(`받아쓰기(${sttConverterOf(argv)}):\n반딧불이 회의록 낱말`);
    expect(row.version).toBe(2);
    expect(audioEntry(s.memoryId, s.sha256)).toMatchObject({ transcription: 'done', converter: sttConverterOf(argv) });
    const hit = db.prepare(`SELECT m.id FROM memory_item_fts f JOIN memory_item m ON m.rowid = f.rowid WHERE memory_item_fts MATCH '반딧불이'`).all();
    expect(hit).toEqual([{ id: s.memoryId }]);
    await waitFor(() => createAndStoreEmbedding.mock.calls.length === 1, 4000, 'embedding');
    expect(createAndStoreEmbedding.mock.calls[0]).toEqual([db, s.memoryId, row.content, 'episodic']);
    expect(runs()).toEqual([{ success: 1, processed: 2, error_count: 0, details_json: null }]);
    expect(JSON.stringify(runs())).not.toContain('반딧불이');
    await waitFor(() => !existsSync(spoolPathFor(root, s.jobId, 'wav')) && !existsSync(workDirFor(root, s.jobId)), 4000, 'files removed');
  });

  it('시간 상한에 걸린 명령은 손자까지 끝나고, 기억은 남고 본문에 실패 줄, job_run 실패', async () => {
    const s = seedAudio();
    const argv = [command('sleep 30 & sleep 30')];
    let pid = 0;
    const runner = createSttRunner({ argv, timeLimitMs: () => 300, killGraceMs: 200 });
    const { createAndStoreEmbedding } = await boot(argv, {
      runner: { start: (job, paths) => { const r = runner.start(job, paths); pid = r.pid; return r; } },
    });
    await waitFor(() => readJob(db, s.jobId) === null, 8000, 'row removed');
    expect(memoryRow(s.memoryId).content).toContain('받아쓰기: 실패(attachment_conversion_timeout)');
    expect(audioEntry(s.memoryId, s.sha256)).toMatchObject({ transcription: 'failed', transcription_error: 'attachment_conversion_timeout' });
    expect(groupMembers(pid)).toEqual([]);
    expect(runs()).toEqual([{ success: 0, processed: 1, error_count: 1, details_json: '{"code":"attachment_conversion_timeout"}' }]);
    await waitFor(() => createAndStoreEmbedding.mock.calls.length === 1, 4000, 'embedding of failure body');
  });

  it('공백만 내는 명령은 attachment_conversion_empty 실패 본문', async () => {
    const s = seedAudio();
    await boot([command('echo "   "')]);
    await waitFor(() => readJob(db, s.jobId) === null, 8000, 'row removed');
    expect(memoryRow(s.memoryId).content).toContain('받아쓰기: 실패(attachment_conversion_empty)');
  });

  it('끝내는 트랜잭션이 본문을 쓴 뒤 실패하면 본문, origin_source, version, 성공 job_run 이 되돌아가고 실패 job_run 한 줄만 남는다', async () => {
    const s = seedAudio();
    db.exec(`CREATE TEMP TRIGGER fail_done BEFORE UPDATE OF state ON attachment_transcription_job
      WHEN NEW.state = 'done' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const { createAndStoreEmbedding } = await boot([command('echo 받아쓴 글')]);
    await waitFor(() => readJob(db, s.jobId) === null, 8000, 'row removed');
    const row = memoryRow(s.memoryId);
    expect(row.content).toBe(s.content);
    expect(row.origin_source).toBe(s.origin);
    expect(row.version).toBe(1);
    // 본문 쓰기의 job_run 은 되돌아가고, 행을 지우는 트랜잭션이 실패 한 줄만 남긴다 (#2110)
    expect(runs()).toEqual([expect.objectContaining({ success: 0, details_json: '{"code":"attachment_conversion_failed"}' })]);
    expect(createAndStoreEmbedding).not.toHaveBeenCalled();
  });

  it('받아쓰는 중 기억을 지우면 자식이 끝나고 본문이 바뀌지 않는다', async () => {
    const s = seedAudio();
    const argv = [command('sleep 30 & sleep 30; echo 늦은 글')];
    await boot(argv);
    await waitFor(() => readJob(db, s.jobId)?.child != null, 8000, 'child recorded');
    const pid = (JSON.parse(readJob(db, s.jobId)!.child!) as { pid: number }).pid;
    db.prepare(`UPDATE memory_item SET is_deleted = 1 WHERE id = ?`).run(s.memoryId);
    await waitFor(() => groupMembers(pid).length === 0, 8000, 'group gone');
    await waitFor(() => readJob(db, s.jobId) === null, 8000, 'row removed');
    expect(memoryRow(s.memoryId).content).toBe(s.content);
    expect(runs()).toEqual([]);
  });

  it('소리 항목이 없어진 기억은 본문을 쓰지 않고 done 표지 없이 지우고 job_run 실패', async () => {
    const s = seedAudio();
    db.prepare(`UPDATE memory_item SET origin_source = NULL WHERE id = ?`).run(s.memoryId);
    await boot([command('echo 받아쓴 글')]);
    await waitFor(() => readJob(db, s.jobId) === null, 8000, 'row removed');
    expect(memoryRow(s.memoryId).content).toBe(s.content);
    expect(runs()).toEqual([{ success: 0, processed: 1, error_count: 1, details_json: '{"code":"transcription_target_missing"}' }]);
  });
});

describe('기동 (#1937 spec 19.5, 19.8)', () => {
  it('꺼졌거나 명령이 없으면 일꾼이 없고 경고도 없다', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mementoConfig.attachmentsEnabled = false;
    mementoConfig.sttCommand = [command('echo')];
    await expect(startAttachmentTranscription(db)).resolves.toBeNull();
    mementoConfig.attachmentsEnabled = true;
    mementoConfig.sttCommand = undefined;
    await expect(startAttachmentTranscription(db)).resolves.toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('첫 칸이 없거나 실행할 수 없으면 값 없는 [CONFIG WARN] 한 줄과 일꾼 없음', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    mementoConfig.attachmentsEnabled = true;
    for (const program of [path.join(dir, 'missing'), dir]) {
      mementoConfig.sttCommand = [program];
      await expect(startAttachmentTranscription(db)).resolves.toBeNull();
    }
    expect(write).toHaveBeenCalledTimes(2);
    for (const [line] of write.mock.calls) {
      expect(String(line)).toMatch(/^\[CONFIG WARN\] MEMENTO_STT_COMMAND /);
      expect(String(line)).not.toContain(dir);
    }
  });

  it('실행할 수 있는 명령이면 일꾼을 띄운다', async () => {
    const { handle } = await boot([command('echo')]);
    expect(handle).not.toBeNull();
  });
});
