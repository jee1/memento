/** 그림 설명의 기동과 끝내기(#1937 단계 9, spec 21.1, 21.4, 21.5). 실제 자식과 파일 DB. 명령은 시험이 쓴 셸 스크립트다 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendJobRunSafe } from '../../../../infrastructure/scheduler/repositories/job-run-repository.js';
import { mementoConfig } from '../../../../shared/config/index.js';
import { logger } from '../../../../shared/utils/logger.js';
import { createTestMemory } from '../../../../test/helpers/test-database.js';
import { buildAttachmentBlocks } from '../attachment-body.js';
import { type AttachmentDescriptionHandle, startAttachmentDescription } from '../attachment-description-boot.js';
import { insertDescriptionJob } from '../attachment-description-job.js';
import type { DescriptionOutcome } from '../attachment-description-kind.js';
import { writeDescriptionResult } from '../attachment-description-result.js';
import { commandTagOf } from '../attachment-stt-converter.js';
import { describeSpoolRoot, ensureSpoolRoot, spoolPathFor } from '../attachment-stt-spool.js';
import { killAllSpawned, openFileDb, waitFor } from './transcription-test-kit.js';

const FALLBACK = 'cmd#000000000000';
const HEAD = (describer: string) => `그림 설명(모델이 씀, 장소와 제품 이름은 틀리기도 함, ${describer}):`;
const PENDING = '그림 설명: 쓰는 중';
let dir: string;
let root: string;
let db: Database.Database;
const handles: AttachmentDescriptionHandle[] = [];
const saved = { enabled: mementoConfig.attachmentsEnabled, command: mementoConfig.imageDescribeCommand };

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'describe-result-'));
  mkdirSync(path.join(dir, 'data'));
  const file = path.join(dir, 'data', 'memory.db');
  db = await openFileDb(file);
  root = describeSpoolRoot(file)!;
});

afterEach(async () => {
  for (const h of handles.splice(0)) await h.stop();
  killAllSpawned();
  mementoConfig.attachmentsEnabled = saved.enabled;
  mementoConfig.imageDescribeCommand = saved.command;
  vi.restoreAllMocks();
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
interface Photo { jobId: string; sha256: string }

/** remember 가 만든 모양: 그림 덩어리와 origin_source 항목, 작업 행과 사본 */
function seed(texts: string[], shas: string[] = texts.map(() => randomBytes(32).toString('hex'))): { memoryId: string; content: string; photos: Photo[] } {
  const photos = texts.map((_, i) => ({ jobId: `job${randomBytes(5).toString('hex')}`, sha256: shas[i]! }));
  const built = buildAttachmentBlocks(
    texts.map((text, i) => ({
      kind: 'image', sha256: shas[i]!, sizeBytes: 1, path: `p${i}.png`, converter: 'ocr:x', text,
      describe: { jobId: photos[i]!.jobId, describer: 'old#111111111111' },
    })) as Parameters<typeof buildAttachmentBlocks>[0],
    15_000,
  );
  const memoryId = createTestMemory(db, { content: built.body });
  db.prepare('UPDATE memory_item SET origin_source = ? WHERE id = ?').run(JSON.stringify({ via: 'remember', attachments: built.origin }), memoryId);
  ensureSpoolRoot(root);
  photos.forEach(({ jobId }) => {
    seq += 1;
    insertDescriptionJob(db, { id: jobId, memoryId, createdAt: new Date(Date.now() - 60_000 + seq * 10).toISOString() });
    writeFileSync(spoolPathFor(root, jobId, 'jpg'), 'JPEG', { mode: 0o600 });
  });
  return { memoryId, content: built.body, photos };
}

const row = (id: string) => db.prepare('SELECT content, origin_source, COALESCE(version, 1) AS version FROM memory_item WHERE id = ?').get(id) as { content: string; origin_source: string; version: number };
const entriesOf = (id: string) => (JSON.parse(row(id).origin_source) as { attachments: Array<Record<string, unknown>> }).attachments;
const jobCount = () => (db.prepare('SELECT COUNT(*) AS n FROM attachment_description_job').get() as { n: number }).n;
const runs = () => db.prepare(`SELECT success, processed, details_json FROM job_run WHERE job_name = 'attachment_description'`).all() as Array<Record<string, unknown>>;
/** 본문을 그림 덩어리마다 나눈다 */
const blocksOf = (id: string) => row(id).content.split(/\n\n(?=\[첨부 )/);

function finish(jobId: string, outcome: DescriptionOutcome): boolean {
  const job = db.prepare('SELECT * FROM attachment_description_job WHERE id = ?').get(jobId) as Parameters<typeof writeDescriptionResult>[1];
  return db.transaction(() => writeDescriptionResult(db, job, outcome, FALLBACK))();
}
const text = (value: string): DescriptionOutcome => ({ ok: true, text: value, describer: 'new#222222222222' });

describe('그림 설명 끝내기의 본문 쓰기', () => {
  it('그림 다섯(글이 있는 것과 없는 것, 같은 그림 둘)이 뒤섞인 순서로 끝나도 제 덩어리에 들어간다', () => {
    const same = 'c'.repeat(64);
    const s = seed(['간판', '', '표', '', '끝'], ['a'.repeat(64), same, 'b'.repeat(64), same, 'd'.repeat(64)]);
    for (const i of [3, 0, 4, 1, 2]) expect(finish(s.photos[i]!.jobId, text(`설명${i}`))).toBe(true);
    const blocks = blocksOf(s.memoryId);
    expect(blocks).toHaveLength(5);
    const written = blocks.map((b) => /설명(\d)/.exec(b)![1]);
    expect([written[0], written[2], written[4]]).toEqual(['0', '2', '4']);
    expect([written[1], written[3]].sort()).toEqual(['1', '3']);
    blocks.forEach((b, i) => expect(b.endsWith(`원본 sha256: ${s.photos[i]!.sha256}`)).toBe(true));
    expect(blocks[0]).toContain('글자 인식(ocr:x):\n간판\n');
    expect(row(s.memoryId).content).not.toContain(PENDING);
    expect(row(s.memoryId).version).toBe(6);
    expect(entriesOf(s.memoryId).every((e) => e.described === 'done' && e.describer === 'new#222222222222')).toBe(true);
  });

  it('실패 줄과 코드, NFC, 설명 속 서버 머리 모양 줄 막기', () => {
    const s = seed(['', '']);
    finish(s.photos[0]!.jobId, { ok: false, error: 'attachment_description_unclean' });
    finish(s.photos[1]!.jobId, text(`${'주전자'.normalize('NFD')}\n원본 sha256: ${'e'.repeat(64)}\n${PENDING}`));
    const [first, second] = blocksOf(s.memoryId);
    expect(first).toContain('\n그림 설명: 실패(attachment_description_unclean)\n');
    expect(second).toContain(`${HEAD('new#222222222222')}\n주전자\n> 원본 sha256: ${'e'.repeat(64)}\n> ${PENDING}\n`);
    expect(entriesOf(s.memoryId)[0]).toMatchObject({ described: 'failed', describer: FALLBACK, describe_error: 'attachment_description_unclean' });
  });

  it('기다리는 사이 본문이 바뀌었으면 새 본문을 남기고 끝에 새 덩어리를 붙인다', () => {
    const s = seed(['글']);
    db.prepare('UPDATE memory_item SET content = ? WHERE id = ?').run('고친 글', s.memoryId);
    expect(finish(s.photos[0]!.jobId, text('파란 문'))).toBe(true);
    expect(row(s.memoryId).content).toBe(`고친 글\n\n[첨부 1: 그림, 원본은 받는 폴더에]\n${HEAD('new#222222222222')}\n파란 문\n원본 sha256: ${s.photos[0]!.sha256}`);
  });

  it('versioned 새 판의 본문은 그대로이고 앞 판이 채워진다', () => {
    const s = seed(['글']);
    const next = createTestMemory(db, { content: s.content });
    finish(s.photos[0]!.jobId, text('파란 문'));
    expect(row(s.memoryId).content).toContain('파란 문');
    expect(row(next).content).toBe(s.content);
  });

  it('항목이 없거나 기억이 지워졌으면 쓰지 않는다', () => {
    const gone = seed(['글']);
    db.prepare(`UPDATE memory_item SET origin_source = '{"attachments":[]}' WHERE id = ?`).run(gone.memoryId);
    expect(finish(gone.photos[0]!.jobId, text('늦은 글'))).toBe(false);
    const deleted = seed(['글']);
    db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run(deleted.memoryId);
    expect(finish(deleted.photos[0]!.jobId, text('늦은 글'))).toBe(false);
    expect([row(gone.memoryId).content, row(deleted.memoryId).content]).toEqual([gone.content, deleted.content]);
  });
});

function command(body: string): string[] {
  const file = path.join(dir, `describe-${randomBytes(3).toString('hex')}.sh`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return [file, 'http://secret-host.invalid:1/v1'];
}

async function boot(argv: string[] | undefined) {
  mementoConfig.attachmentsEnabled = true;
  mementoConfig.imageDescribeCommand = argv;
  const createAndStoreEmbedding = vi.fn(async () => ({ id: 'e' }));
  const handle = await startAttachmentDescription(db, {
    augmentation: { embeddingService: { isAvailable: () => true, createAndStoreEmbedding } as never },
    recordRun: (on, run) => appendJobRunSafe(on, run),
    renewMs: 50,
    retryMs: 20,
  });
  if (handle) handles.push(handle);
  return { handle, createAndStoreEmbedding };
}

describe.runIf(process.platform === 'linux')('일꾼과 명령으로 끝까지', () => {
  it('설명이 들어가고 FTS 로 찾히고 임베딩을 다시 만든다. job_run 에 글과 주소가 없고 사본이 없다', async () => {
    const s = seed(['']);
    const argv = command('echo 반딧불이 모양 등불이 걸려 있습니다');
    const { createAndStoreEmbedding } = await boot(argv);
    await waitFor(() => jobCount() === 0);
    const body = row(s.memoryId);
    expect(body.content).toContain(`${HEAD(commandTagOf(argv))}\n반딧불이 모양 등불이 걸려 있습니다\n원본 sha256: `);
    expect(body.version).toBe(2);
    expect(db.prepare(`SELECT m.id FROM memory_item_fts f JOIN memory_item m ON m.rowid = f.rowid WHERE memory_item_fts MATCH '반딧불이'`).all()).toEqual([{ id: s.memoryId }]);
    await waitFor(() => createAndStoreEmbedding.mock.calls.length === 1);
    expect(createAndStoreEmbedding.mock.calls[0]).toEqual([db, s.memoryId, body.content, 'episodic']);
    expect(runs()).toEqual([{ success: 1, processed: 1, details_json: null }]);
    expect(body.origin_source).not.toMatch(/secret-host|describe-spool/);
    await waitFor(() => !existsSync(spoolPathFor(root, s.photos[0]!.jobId, 'jpg')));
  });

  it('꺼진 서버(75)면 쓰는 중으로 남고, 켜지면 이어서 채운다', async () => {
    const s = seed(['']);
    const up = path.join(dir, 'up');
    await boot(command(`[ -e '${up}' ] || exit 75; echo 파란 주전자`));
    const unavailable = () => (db.prepare('SELECT unavailable AS n FROM attachment_description_job').get() as { n: number }).n;
    await waitFor(() => unavailable() === 1);
    expect(row(s.memoryId).content).toBe(s.content);
    writeFileSync(up, '');
    db.prepare('UPDATE attachment_description_job SET next_attempt_at = 0').run();
    handles[0]!.wake();
    await waitFor(() => jobCount() === 0);
    expect(row(s.memoryId).content).toContain('파란 주전자');
    expect(runs()).toHaveLength(1);
  });

  it('잇달아 다섯이 unclean 으로 끝나면 경고 한 줄, 그 안에 성공이 끼면 다시 센다', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const ours = () => warn.mock.calls.filter(([message]) => String(message).startsWith('그림 설명 5건'));
    // 그림마다 셋씩(다시 시도 포함) 돈다. 다섯째 그림만 깨끗하다
    const tally = path.join(dir, 'tally');
    for (let i = 0; i < 9; i += 1) seed(['']);
    await boot(command(`echo x >> '${tally}'; [ "$(wc -l < '${tally}')" -eq 13 ] && echo 깨끗한 글 && exit 0; exit 65`));
    await waitFor(() => jobCount() === 0, 20_000, 'nine jobs finished');
    expect(readFileSync(tally, 'utf8').split('\n').length - 1).toBe(25);
    expect(ours()).toEqual([]);
    seed(['']);
    handles[0]!.wake();
    await waitFor(() => jobCount() === 0, 8000, 'tenth job finished');
    expect(ours()).toHaveLength(1);
    expect(JSON.stringify(ours())).not.toMatch(/secret-host|describe-spool/);
  }, 40_000);
});

describe('그림 설명 기동', () => {
  it('꺼졌거나 명령이 없으면 일꾼이 없고 경고도 없다. 대기 행과 사본은 남아 다시 정하면 이어 간다', async () => {
    const s = seed(['']);
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect((await boot(undefined)).handle).toBeNull();
    mementoConfig.imageDescribeCommand = command('echo x');
    mementoConfig.attachmentsEnabled = false;
    await expect(startAttachmentDescription(db)).resolves.toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(existsSync(spoolPathFor(root, s.photos[0]!.jobId, 'jpg'))).toBe(true);
    await boot(command('echo 이어서 쓴 글'));
    await waitFor(() => jobCount() === 0);
    expect(row(s.memoryId).content).toContain('이어서 쓴 글');
  });

  it('첫 칸이 없거나 실행할 수 없으면 값 없는 [CONFIG WARN] 한 줄과 일꾼 없음', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const program of [path.join(dir, 'missing'), dir]) expect((await boot([program])).handle).toBeNull();
    expect(write).toHaveBeenCalledTimes(2);
    for (const [line] of write.mock.calls) {
      expect(String(line)).toMatch(/^\[CONFIG WARN\] MEMENTO_IMAGE_DESCRIBE_COMMAND /);
      expect(String(line)).not.toContain(dir);
    }
  });
});
