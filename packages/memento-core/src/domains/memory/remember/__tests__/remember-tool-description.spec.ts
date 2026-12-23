/**
 * remember 의 그림 설명 작업 만들기 (#1937 단계 9, spec 21.2, 21.3, 16절 「단계 9 시험」).
 * 실제 받는 폴더, 실제 사본 폴더, 파일 DB. 일꾼은 가짜 handle 이고 그림 변환은 사본을 쓰는 가짜로 바꾼다.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { DatabaseUtils } from '../../../../shared/utils/database.js';
import { getExposedTools } from '../../../../tools/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';
import type { ConvertInput } from '../../attachment/attachment-converter.js';
import { DESCRIPTION_QUEUE_LIMIT, insertDescriptionJob } from '../../attachment/attachment-description-job.js';
import { writeDescriptionResult } from '../../attachment/attachment-description-result.js';
import { AttachmentError } from '../../attachment/attachment-errors.js';
import { attachmentViewsForOrigins } from '../../attachment/attachment-read-view.js';
import { attachmentLocationLines } from '../../tools/attachment-locations.js';
import { commandTagOf } from '../../attachment/attachment-stt-converter.js';
import { describeSpoolRoot } from '../../attachment/attachment-stt-spool.js';
import { RememberTool } from '../remember-tool.js';

const convertAttachment = vi.hoisted(() => vi.fn());
vi.mock('../../attachment/attachment-converter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../attachment/attachment-converter.js')>()),
  convertAttachment,
}));

const findNearDuplicateCandidates = vi.hoisted(() => vi.fn());
vi.mock('../remember-tool-near-duplicate.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../remember-tool-near-duplicate.js')>();
  findNearDuplicateCandidates.mockImplementation(original.findNearDuplicateCandidates);
  return { ...original, findNearDuplicateCandidates };
});

const COMMAND = ['/usr/local/bin/node', '/app/scripts/describe.mjs', 'http://10.0.0.5:8000/v1/chat/completions', 'm'];
const DESCRIBER = commandTagOf(COMMAND);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = (fill: number) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, fill)]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const PENDING = '그림 설명: 쓰는 중';

let base: string;
let inbox: string;
let spoolRoot: string;
let db: Database.Database;
let wake: ReturnType<typeof vi.fn>;
let context: ToolContext;
let ocrText: string;
const KEYS = ['attachmentsEnabled', 'attachmentInboxDir', 'attachmentTextMaxChars', 'attachmentPdfOcrMaxPages', 'sttCommand', 'imageDescribeCommand', 'rememberDedupMode'] as const;
const saved = { config: Object.fromEntries(KEYS.map((k) => [k, mementoConfig[k]])), dbPath: process.env.DB_PATH };

beforeEach(async () => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-describe-')));
  inbox = path.join(base, 'inbox');
  mkdirSync(inbox);
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  spoolRoot = describeSpoolRoot(process.env.DB_PATH)!;
  Object.assign(mementoConfig, {
    attachmentsEnabled: true, attachmentInboxDir: inbox, attachmentTextMaxChars: 15_000, attachmentPdfOcrMaxPages: 0,
    sttCommand: undefined, imageDescribeCommand: COMMAND,
  });
  db = await openFileDb(process.env.DB_PATH);
  wake = vi.fn();
  context = { db, services: { attachmentDescription: { wake, stop: async () => undefined } } } as unknown as ToolContext;
  ocrText = '';
  findNearDuplicateCandidates.mockClear();
  convertAttachment.mockReset();
  convertAttachment.mockImplementation(async (input: ConvertInput) => {
    if (input.describeCopy) writeFileSync(path.join(input.jobDir, 'describe.jpg'), JPEG);
    return { text: ocrText, converter: 'ocr:fake' };
  });
});

afterEach(() => {
  Object.assign(mementoConfig, saved.config);
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  if (db.open) db.close();
  rmSync(base, { recursive: true, force: true });
});

function payload(result: Awaited<ReturnType<RememberTool['handle']>>): Record<string, any> {
  const parsed = JSON.parse((result.content?.[0] as { text?: string } | undefined)?.text ?? '{}') as Record<string, any>;
  return parsed.data ?? parsed;
}
function put(name: string, bytes: Buffer): { path: string } {
  mkdirSync(path.dirname(path.join(inbox, name)), { recursive: true });
  writeFileSync(path.join(inbox, name), bytes);
  return { path: name };
}
const call = (params: Record<string, unknown>, ctx = context) => new RememberTool().handle({ type: 'episodic', ...params } as never, ctx);
const remember = async (params: Record<string, unknown>, ctx = context) => payload(await call(params, ctx));
const memories = () => db.prepare('SELECT id, content, origin_source, num_times FROM memory_item WHERE COALESCE(is_deleted, 0) = 0 ORDER BY rowid').all() as Array<{ id: string; content: string; origin_source: string; num_times: number | null }>;
const entries = (id: string) => (JSON.parse(memories().find((m) => m.id === id)!.origin_source) as { attachments: Array<Record<string, any>> }).attachments;
const jobs = () => db.prepare('SELECT id, memory_id, state FROM attachment_description_job ORDER BY rowid').all() as Array<{ id: string; memory_id: string; state: string }>;
const copies = () => (existsSync(spoolRoot) ? readdirSync(spoolRoot).sort() : []);
const copiesOfJobs = () => jobs().map((j) => `${j.id}.jpg`).sort();

/** 일꾼이 그 작업을 끝낸 모양 */
function finish(jobId: string, outcome: Parameters<typeof writeDescriptionResult>[2]): void {
  const job = db.prepare('SELECT * FROM attachment_description_job WHERE id = ?').get(jobId) as never;
  expect(writeDescriptionResult(db, job, outcome, DESCRIBER)).toBe(true);
  db.prepare('DELETE FROM attachment_description_job WHERE id = ?').run(jobId);
}
const done = (text: string) => ({ ok: true as const, text, describer: DESCRIBER });

function expectNothingLeft(): void {
  expect([memories(), jobs(), copies()]).toEqual([[], [], []]);
}

describe('그림 설명: 켜기와 범위', () => {
  it('일꾼이 없으면 사본도 작업도 없고 본문과 응답이 지금과 같다. 글자 없는 그림은 거절한다', async () => {
    const off = { db, services: {} } as ToolContext;
    expect((await call({ attachments: [put('a.png', png(1))] }, off)).error).toBe('attachment_conversion_empty');
    ocrText = '간판 글자';
    const result = await remember({ content: '가게', attachments: [put('a.png', png(1))] }, off);
    expect(memories()[0]!.content).toBe(`가게\n\n[첨부 1: 그림, 원본은 받는 폴더에]\n글자 인식(ocr:fake):\n간판 글자\n원본 sha256: ${sha256(png(1))}`);
    expect(Object.keys(result.attachments[0])).not.toContain('described');
    expect(Object.keys(entries(result.memory_id)[0]!).filter((k) => k.startsWith('descri'))).toEqual([]);
    expect(convertAttachment.mock.calls.every(([input]) => !('describeCopy' in input))).toBe(true);
    expect([jobs(), copies()]).toEqual([[], []]);
  });

  it('글자 없는 그림도 기억이 바로 생기고 작업, 0600 사본, 쓰는 중 줄, 응답의 queued 가 함께 생긴다', async () => {
    const result = await remember({ attachments: [put('a.png', png(1))] });
    const [job] = jobs();
    expect(job).toMatchObject({ memory_id: result.memory_id, state: 'queued' });
    expect(memories()[0]!.content).toBe(`[첨부 1: 그림, 원본은 받는 폴더에]\n${PENDING}\n원본 sha256: ${sha256(png(1))}`);
    expect(entries(result.memory_id)[0]).toMatchObject({ described: 'queued', describer: DESCRIBER, describe_job: job!.id, caller_description: false });
    expect(result.attachments[0]).toMatchObject({ kind: 'image', described: 'queued' });
    expect(copies()).toEqual([`${job!.id}.jpg`]);
    expect(statSync(path.join(spoolRoot, copies()[0]!)).mode & 0o777).toBe(0o600);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(DESCRIBER).toMatch(/^node#[0-9a-f]{12}$/);
  });

  it('호출자 설명이 있는 그림과 PDF 에는 작업이 없고, 공백뿐인 설명은 없는 것과 같다', async () => {
    ocrText = '글';
    const result = await remember({
      content: '여럿',
      attachments: [{ ...put('a.png', png(1)), description: '파란 문' }, put('b.pdf', Buffer.from('%PDF-1.4 x')), { ...put('c.png', png(3)), description: '  ' }],
    });
    expect(jobs()).toHaveLength(1);
    expect(entries(result.memory_id).map((e) => e.described)).toEqual([undefined, undefined, 'queued']);
    expect(copies()).toEqual(copiesOfJobs());
  });

  it('작업마다 1,000자를 먼저 떼고 남은 몫을 변환 글에 준다', async () => {
    mementoConfig.attachmentTextMaxChars = 5000;
    ocrText = '가'.repeat(6000);
    const result = await remember({ attachments: [put('a.png', png(1)), put('b.png', png(2))] });
    expect(result.attachments.map((a: { text_chars: number }) => a.text_chars).reduce((x: number, y: number) => x + y, 0)).toBe(3000);
  });
});

describe('그림 설명: 호출 전체 상한', () => {
  afterEach(() => vi.useRealTimers());

  it('그림 다섯이 저마다 제 몫을 다 써도 300초 안에 끝나고 모두 저장된다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const write = convertAttachment.getMockImplementation()!;
    convertAttachment.mockImplementation(async (input: ConvertInput) => {
      vi.setSystemTime(Date.now() + Math.min(60_000, input.timeoutMs!) + 500);
      return write(input);
    });
    const result = await remember({ attachments: [1, 2, 3, 4, 5].map((n) => put(`${n}.png`, png(n))) });
    expect(Date.now() - start).toBeLessThan(290_000);
    expect(convertAttachment.mock.calls.every(([input]) => input.timeoutMs > 50_000)).toBe(true);
    expect(result.attachments).toHaveLength(5);
    expect(jobs()).toHaveLength(5);
  });
});

describe('그림 설명: 저장하지 못한 호출은 아무것도 남기지 않는다', () => {
  it('뒤 첨부의 변환 실패, 디스크 부족', async () => {
    const write = convertAttachment.getMockImplementation()!;
    convertAttachment.mockImplementationOnce(write).mockRejectedValueOnce(new AttachmentError('attachment_conversion_failed'));
    expect((await call({ attachments: [put('a.png', png(1)), put('b.png', png(2))] })).error).toBe('attachment_conversion_failed');
    expectNothingLeft();
    convertAttachment.mockRejectedValueOnce(new AttachmentError('attachment_storage_full'));
    expect((await call({ attachments: [put('a.png', png(1))] })).error).toBe('attachment_storage_full');
    expectNothingLeft();
  });

  it('대기열이 차 있으면 변환하기 전에 attachment_busy, 둘째 그림에서 차면 기억까지 되돌린다', async () => {
    const createdAt = new Date().toISOString();
    db.transaction(() => {
      for (let i = 0; i < DESCRIPTION_QUEUE_LIMIT - 1; i += 1) insertDescriptionJob(db, { id: `q${i}`, memoryId: 'other', createdAt });
    })();
    expect((await call({ attachments: [put('a.png', png(1)), put('b.png', png(2))] })).error).toBe('attachment_busy');
    expect([memories(), copies(), jobs().length]).toEqual([[], [], DESCRIPTION_QUEUE_LIMIT - 1]);
    insertDescriptionJob(db, { id: 'last', memoryId: 'other', createdAt });
    convertAttachment.mockClear();
    expect((await call({ attachments: [put('a.png', png(1))] })).error).toBe('attachment_busy');
    expect(convertAttachment).not.toHaveBeenCalled();
    expect([memories(), copies()]).toEqual([[], []]);
  });

  it('행을 쓰다 던지면 사본을 지운다', async () => {
    db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON attachment_description_job BEGIN SELECT RAISE(ABORT, 'no'); END`);
    await expect(call({ attachments: [put('a.png', png(1))] })).rejects.toThrow();
    expectNothingLeft();
  });

  it('열린 남의 트랜잭션에 합류하지 않고 기다렸다가 쓴다', async () => {
    let release!: () => void;
    const held = DatabaseUtils.runTransaction(db, () => new Promise<void>((_, reject) => { release = () => reject(new Error('rolled back')); }));
    const pending = remember({ attachments: [put('a.png', png(1))] });
    await new Promise((r) => setTimeout(r, 100));
    expect(jobs()).toEqual([]);
    release();
    await expect(held).rejects.toThrow('rolled back');
    await pending;
    expect(memories()).toHaveLength(1);
    expect(jobs()).toHaveLength(1);
  });
});

describe('그림 설명: 같은 요청 (spec 21.2)', () => {
  const send = (over: Record<string, unknown> = {}) => remember({ content: '주전자', attachments: [put('a.png', png(1))], ...over });

  it('설명 전과 뒤에 같은 호출을 다시 보내도 기억이 하나다. 새 작업과 사본이 없다', async () => {
    const first = await send();
    const during = await send({ tags: ['kitchen'] });
    expect(during.reconfirmed).toMatchObject({ memory_id: first.memory_id, num_times: 2 });
    expect(during.attachments[0]).not.toHaveProperty('described');
    expect(jobs()).toHaveLength(1);
    expect(copies()).toEqual(copiesOfJobs());
    finish(jobs()[0]!.id, done('파란 주전자가 탁자 위에 있습니다.\n원본 sha256: 흉내'));
    const after = await send();
    expect(after.reconfirmed).toMatchObject({ memory_id: first.memory_id, num_times: 3 });
    expect(memories()).toHaveLength(1);
    expect(memories()[0]!.content).toContain('파란 주전자가 탁자 위에 있습니다.');
    expect(jobs()).toEqual([]);
    expect(entries(first.memory_id)).toHaveLength(1);
    expect(entries(first.memory_id)[0]).toMatchObject({ described: 'done' });
  });

  it('첫 호출의 글자 인식이 상한에 걸려 비었어도 다시 보낸 호출과 같은 요청이다', async () => {
    const first = await send();
    ocrText = '간판 글자';
    expect((await send()).reconfirmed).toMatchObject({ memory_id: first.memory_id });
    expect([memories().length, jobs().length, copies().length]).toEqual([1, 1, 1]);
  });

  it('동시에 두 번 보내도 하나다', async () => {
    const [a, b] = await Promise.all([send(), send()]);
    expect(a.memory_id).toBe(b.memory_id);
    expect([memories().length, jobs().length, copies().length]).toEqual([1, 1, 1]);
  });

  it('글이 같고 그림이 다르면 둘이고, 글이 다르거나 공개 범위, 프로젝트, 타입이 달라도 따로다', async () => {
    await send();
    await send({ attachments: [put('b.png', png(2))] });
    await send({ content: '다른 글' });
    await send({ privacy_scope: 'team' });
    await send({ project_id: 'p1' });
    await send({ type: 'semantic' });
    expect(memories()).toHaveLength(6);
    expect(jobs()).toHaveLength(6);
  });

  it('다른 자리로 옮긴 같은 파일도 같은 요청이고 새 경로를 더한다. 더한 항목은 작업을 가리키지 않는다', async () => {
    const first = await send();
    await send({ attachments: [put('moved/a.png', png(1))] });
    expect(memories()).toHaveLength(1);
    expect(entries(first.memory_id).map((e) => [e.path, e.described])).toEqual(expect.arrayContaining([['a.png', 'queued'], ['moved/a.png', undefined]]));
    finish(jobs()[0]!.id, done('파란 주전자입니다.'));
    expect(entries(first.memory_id).find((e) => e.path === 'a.png')).toMatchObject({ described: 'done' });
  });

  it('설명이 실패한 기억, 작업 행이 없어진 기억(지웠다 되살림)이면 새로 만들어 설명한다', async () => {
    const failed = await send();
    finish(jobs()[0]!.id, { ok: false, error: 'attachment_description_unclean' });
    const orphan = await send();
    expect(orphan.memory_id).not.toBe(failed.memory_id);
    db.prepare('DELETE FROM attachment_description_job').run();
    const fresh = await send();
    expect([failed.memory_id, orphan.memory_id]).not.toContain(fresh.memory_id);
    expect(jobs()).toMatchObject([{ memory_id: fresh.memory_id }]);
  });

  it('그림 둘 가운데 하나만 작업이 살아 있으면 같은 요청으로 보지 않는다', async () => {
    const two = { attachments: [put('a.png', png(1)), put('b.png', png(2))] };
    const first = await send(two);
    db.prepare('DELETE FROM attachment_description_job WHERE id = ?').run(jobs()[0]!.id);
    expect((await send(two)).memory_id).not.toBe(first.memory_id);
  });

  it('지운 기억은 후보가 아니다', async () => {
    const first = await send();
    db.prepare('UPDATE memory_item SET is_deleted = 1 WHERE id = ?').run(first.memory_id);
    expect((await send()).memory_id).not.toBe(first.memory_id);
  });
});

describe('그림 설명: 중복 판정', () => {
  it('근접 중복 판정을 건너뛰고, 설명을 기다리는 기억은 다른 호출의 다시 확인됨 대상이 아니다', async () => {
    mementoConfig.rememberDedupMode = 'strict';
    const photo = await remember({ content: '사진', attachments: [put('a.png', png(1))] });
    expect(findNearDuplicateCandidates).not.toHaveBeenCalled();
    mementoConfig.rememberDedupMode = 'off';
    const body = memories()[0]!.content;
    const during = await remember({ content: body });
    expect(during.memory_id).not.toBe(photo.memory_id);
    db.prepare('DELETE FROM memory_item WHERE id = ?').run(during.memory_id);
    db.prepare('DELETE FROM attachment_description_job').run();
    expect((await remember({ content: body })).reconfirmed).toMatchObject({ memory_id: photo.memory_id });
  });
});

describe('그림 설명: 조회 (spec 21.5)', () => {
  it('작업 행이 있으면 그 상태, 없는 queued 는 cancelled, 모르는 오류 코드와 작업 id 는 내보내지 않는다', async () => {
    const image = (name: string, over: Record<string, unknown>) => ({ kind: 'image', sha256: 'a'.repeat(64), size_bytes: 1, path: name, converter: 'ocr:x', caller_description: false, ...over });
    const origin = JSON.stringify({ attachments: [
      image('a.png', { described: 'queued', describe_job: 'j1' }),
      image('b.png', { described: 'queued', describe_job: 'j2' }),
      image('c.png', { described: 'done', describe_job: 'j3' }),
      image('d.png', { described: 'failed', describe_error: 'attachment_description_unclean' }),
      image('e.png', { described: 'failed', describe_error: '<script>' }),
      image('f.png', { described: 'queued', describe_job: 'gone' }),
      image('g.png', {}),
      image('h.png', { described: 'odd' }),
    ] });
    for (const id of ['j1', 'j2']) insertDescriptionJob(db, { id, memoryId: 'mem1', createdAt: new Date().toISOString() });
    db.prepare(`UPDATE attachment_description_job SET state = 'running' WHERE id = 'j2'`).run();
    const views = (await attachmentViewsForOrigins([{ id: 'mem1', originSource: origin }], new Set(['mem1']), db)).get('mem1')!;
    expect(views.map((v) => v.described)).toEqual([
      { state: 'queued' }, { state: 'running' }, { state: 'done' },
      { state: 'failed', error: 'attachment_description_unclean' }, { state: 'failed' }, { state: 'cancelled' }, undefined, undefined,
    ]);
    expect(JSON.stringify(views)).not.toMatch(/describe_job|"j1"/);
    expect(attachmentLocationLines(1, views).map((l) => l.match(/\((.*?)\)/)?.[1])).toEqual([
      '없음, 설명 쓰는 중', '없음, 설명 쓰는 중', '없음', '없음, 설명 실패', '없음, 설명 실패', '없음', '없음', '없음',
    ]);
  });
});

describe('그림 설명: 도구 설명', () => {
  const attachmentsText = (tool: RememberTool) =>
    (tool.getDefinition().inputSchema as { properties: { attachments: { description: string } } }).properties.attachments.description;
  const NOTE = ' 적지 않으면 서버가 나중에 채운다.';

  it.each([false, true].flatMap((stt) => [0, 12].map((pages) => [stt, pages] as const)))(
    '켠 설치에만 한 줄을 더하고 core 정의 합계가 7,500자 안이다 (받아쓰기 %s, 쪽 읽기 %i)',
    (stt, pages) => {
      Object.assign(mementoConfig, { sttCommand: stt ? ['/opt/stt'] : undefined, attachmentPdfOcrMaxPages: pages });
      const on = new RememberTool();
      mementoConfig.imageDescribeCommand = undefined;
      const off = new RememberTool();
      expect(attachmentsText(on)).toContain(`${NOTE} 얼굴로 사람을`);
      expect(attachmentsText(on).replace(NOTE, '')).toBe(attachmentsText(off));
      const total = getExposedTools('core').reduce((sum, tool) => {
        const def = tool.name === 'remember' ? on.getDefinition() : tool;
        return sum + JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema }).length;
      }, 0);
      expect(total).toBeLessThanOrEqual(7500);
    },
  );
});
