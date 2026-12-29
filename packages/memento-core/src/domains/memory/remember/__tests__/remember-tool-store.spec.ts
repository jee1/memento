/**
 * remember 의 복사본 보관 (#1937 단계 3, spec 10.1, 10.5, 16절 「단계 3 시험」).
 * 실제 받는 폴더, 실제 보관 폴더, 파일 DB. 그림 변환은 가짜로 바꾸고 디스크 여유와 쓰기 오류만 흉내 낸다.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { opensInboxFile } from '../../../../shared/utils/attachment-egress.js';
import { DatabaseUtils } from '../../../../shared/utils/database.js';
import { getExposedTools } from '../../../../tools/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { dirOf, filesUnder, fingerprint, forget, modeOf, rows, shaOf } from '../../attachment/__tests__/store-test-kit.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';
import type { ConvertInput } from '../../attachment/attachment-converter.js';
import { runAttachmentPurge } from '../../attachment/attachment-store-purge.js';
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

/** 디스크 흉내: free 는 statfs 의 여유, failWrite 는 이름이 맞는 임시 파일에 쓰는 순간의 오류, onWrite 는 한 조각을 쓴 뒤 */
const disk = vi.hoisted(() => ({
  free: null as number | null,
  statfsCalls: 0,
  failWrite: null as { path: string; code: string } | null,
  onWrite: null as (() => void) | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    statfs: async (target: string) => {
      disk.statfsCalls += 1;
      const real = await original.statfs(target);
      return disk.free === null ? real : { ...real, bsize: 1, bavail: disk.free };
    },
    open: async (...args: Parameters<typeof original.open>): Promise<FileHandle> => {
      const handle = await original.open(...args);
      const write = handle.write.bind(handle) as (...a: unknown[]) => Promise<unknown>;
      if (String(args[0]).includes(`${path.sep}tmp${path.sep}`) && args[1] !== undefined) {
        handle.write = (async (...a: unknown[]) => {
          const fail = disk.failWrite;
          if (fail && String(args[0]).includes(fail.path)) throw Object.assign(new Error('write'), { code: fail.code });
          const done = await write(...a);
          disk.onWrite?.();
          return done;
        }) as never;
      }
      return handle;
    },
  };
});

const MIB = 1024 * 1024;
const STT = ['/opt/stt/bin/python', '/opt/stt/stt.py'];
const DESCRIBE = ['/usr/local/bin/node', '/app/scripts/describe.mjs'];
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = (fill = 7, size = 64) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(size, fill)]);
const pdf = (fill = 65) => Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), Buffer.alloc(64, fill)]);
function wav(seconds: number, fill = 0): Buffer {
  const data = Buffer.alloc(8000 * seconds * 2, fill);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const KEYS = ['attachmentsEnabled', 'attachmentInboxDir', 'attachmentInboxHostDir', 'attachmentMaxBytes', 'attachmentTextMaxChars', 'attachmentPdfOcrMaxPages', 'attachmentStoreMaxBytes',
  'attachmentStoreDir', 'sttCommand', 'sttMaxBytes', 'sttMaxSeconds', 'imageDescribeCommand', 'rememberDedupMode', 'dbPath'] as const;
const saved = { config: Object.fromEntries(KEYS.map((k) => [k, mementoConfig[k]])), dbPath: process.env.DB_PATH };

let base: string;
let inbox: string;
let root: string;
let db: Database.Database;
let context: ToolContext;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-store-')));
  inbox = path.join(base, 'inbox');
  root = path.join(base, 'data', 'attachments');
  mkdirSync(inbox);
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  Object.assign(mementoConfig, {
    attachmentsEnabled: true, attachmentInboxDir: inbox, attachmentInboxHostDir: undefined, attachmentMaxBytes: 10 * MIB, attachmentTextMaxChars: 15_000, attachmentPdfOcrMaxPages: 0,
    attachmentStoreMaxBytes: 200 * MIB, attachmentStoreDir: undefined, sttCommand: undefined, sttMaxBytes: 200 * MIB, sttMaxSeconds: 1800, imageDescribeCommand: undefined, dbPath: process.env.DB_PATH,
  });
  db = await openFileDb(process.env.DB_PATH);
  const worker = () => ({ wake: vi.fn(), stop: async () => undefined });
  context = { db, services: { attachmentTranscription: worker(), attachmentDescription: worker() } } as unknown as ToolContext;
  Object.assign(disk, { free: null, statfsCalls: 0, failWrite: null, onWrite: null });
  findNearDuplicateCandidates.mockClear();
  convertAttachment.mockReset();
  convertAttachment.mockImplementation(async (input: ConvertInput) => {
    if (input.describeCopy) writeFileSync(path.join(input.jobDir, 'describe.jpg'), JPEG);
    return { text: '그림 속 글', converter: 'ocr:fake' };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(mementoConfig, saved.config);
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  if (db.open) db.close();
  rmSync(base, { recursive: true, force: true });
});

const call = (params: Record<string, unknown>) => new RememberTool().handle({ type: 'episodic', ...params } as never, context);
function payload(result: Awaited<ReturnType<RememberTool['handle']>>): Record<string, any> {
  const parsed = JSON.parse((result.content?.[0] as { text?: string } | undefined)?.text ?? '{}') as Record<string, any>;
  return parsed.data ?? parsed;
}
const remember = async (params: Record<string, unknown>) => payload(await call(params));
function put(name: string, bytes: Buffer): { path: string } {
  writeFileSync(path.join(inbox, name), bytes);
  return { path: name };
}
const memories = () => db.prepare('SELECT id, content, origin_source FROM memory_item WHERE COALESCE(is_deleted, 0) = 0 ORDER BY rowid').all() as Array<{ id: string; content: string; origin_source: string }>;
const origins = (id: string) => (JSON.parse(memories().find((m) => m.id === id)!.origin_source) as { attachments: Array<Record<string, unknown>> }).attachments;
const jobCount = () => ['attachment_transcription_job', 'attachment_description_job'].map((t) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
/** 제자리에 놓인 복사본(표지와 tmp 뺌) */
const copies = () => filesUnder(root).filter((f) => !f.startsWith('tmp') && !f.endsWith('.memento-store'));
const stages = () => filesUnder(path.join(root, 'tmp'));
const copyOf = (bytes: Buffer, ext: string) => path.join(dirOf(db), shaOf(bytes).slice(0, 2), `${shaOf(bytes)}.${ext}`);

/** 기억, 행, 작업, 복사본, 임시 파일이 모두 없다 */
function expectNothingLeft(): void {
  expect({ memories: memories(), rows: rows(db), jobs: jobCount(), copies: copies(), stages: stages(), spool: filesUnder(path.join(base, 'data', 'tmp')) })
    .toEqual({ memories: [], rows: [], jobs: [0, 0], copies: [], stages: [], spool: [] });
}

describe('보관을 끈 설치', () => {
  beforeEach(() => { mementoConfig.attachmentStoreMaxBytes = 0; });

  it.each([['그림만', false], ['받아쓰기도 켬', true]])('%s: 응답, 기억, 첨부 기록에 보관 칸이 없고 보관 폴더와 여유 확인이 없다', async (_name, stt) => {
    if (stt) mementoConfig.sttCommand = STT;
    const sound = stt ? [put('b.wav', wav(1))] : [];
    const result = await remember({ content: '가게', attachments: [put('a.png', png()), ...sound] });
    expect(result.attachments[0]).toEqual({
      index: 1, kind: 'image', sha256: shaOf(png()), size_bytes: png().length, converter: 'ocr:fake', text_chars: 6, text_truncated: false, description_chars: 0,
    });
    expect(memories()[0]!.content).toContain(`가게\n\n[첨부 1: 그림, 원본은 받는 폴더에]\n글자 인식(ocr:fake):\n그림 속 글\n원본 sha256: ${shaOf(png())}`);
    expect(JSON.stringify([result, memories()])).not.toContain('stored');
    expect(origins(result.memory_id)).toHaveLength(1 + sound.length);
    expect([rows(db), existsSync(root), disk.statfsCalls]).toEqual([[], false, 0]);
  });

  it('같은 요청과 같은 소리의 응답에도 보관 칸이 없다', async () => {
    const first = await remember({ content: '가게', attachments: [put('a.png', png())] });
    const again = await remember({ content: '가게', attachments: [{ path: 'a.png' }] });
    expect(again.reconfirmed.memory_id).toBe(first.memory_id);
    mementoConfig.sttCommand = STT;
    await remember({ content: '회의', attachments: [put('b.wav', wav(1))] });
    const same = await remember({ content: '회의', attachments: [{ path: 'b.wav' }] });
    expect(same.deduplicated).toBeDefined();
    expect(JSON.stringify([first, again, same])).not.toContain('stored');
    expect(existsSync(root)).toBe(false);
  });
});

describe('보관을 켠 설치: 저장', () => {
  it('받는 폴더의 원본을 고치고 옮기고 지워도 복사본의 sha256 이 같고, 기억을 지우면 정리가 복사본도 지운다', async () => {
    const files = { 'a.png': png(), 'b.pdf': pdf() };
    const result = await remember({ content: '영수증', attachments: Object.entries(files).map(([name, bytes]) => put(name, bytes)) });
    expect(result.attachments.map((a: any) => [a.stored, a.stored_notice])).toEqual([[true, undefined], [true, undefined]]);
    expect(origins(result.memory_id).map((a) => a.stored)).toEqual([true, true]);
    expect(rows(db)).toMatchObject([
      { memory_id: result.memory_id, role: 'full', sha256: shaOf(png()), source_sha256: shaOf(png()), media_type: 'image/png', size_bytes: png().length },
      { memory_id: result.memory_id, role: 'full', sha256: shaOf(pdf()), source_sha256: shaOf(pdf()), media_type: 'application/pdf', size_bytes: pdf().length },
    ]);
    appendFileSync(path.join(inbox, 'a.png'), 'x');
    renameSync(path.join(inbox, 'a.png'), path.join(inbox, 'moved.png'));
    rmSync(path.join(inbox, 'b.pdf'));
    expect(shaOf(readFileSync(copyOf(png(), 'png')))).toBe(shaOf(png()));
    expect(shaOf(readFileSync(copyOf(pdf(), 'pdf')))).toBe(shaOf(pdf()));
    const kept = fingerprint(inbox);
    forget(db, result.memory_id);
    expect(await runAttachmentPurge(db)).toBe('clean');
    expect([copies(), rows(db), stages()]).toEqual([[], [], []]);
    expect(fingerprint(inbox)).toEqual(kept);
  });

  it('umask 와 상관없이 복사본은 0600, 폴더는 0700 이고 확장자는 앞 바이트로 정한다', async () => {
    const previous = process.umask(0);
    try {
      await remember({ content: '사진', attachments: [put('photo.txt', png())] });
    } finally {
      process.umask(previous);
    }
    const file = copyOf(png(), 'png');
    expect([modeOf(file), modeOf(path.dirname(file)), modeOf(dirOf(db)), modeOf(root)]).toEqual([0o600, 0o700, 0o700, 0o700]);
  });

  it('두 기억이 같은 파일을 쓰면 복사본은 하나고 마지막 기억이 지워질 때 없어진다', async () => {
    const one = await remember({ content: '하나', attachments: [put('a.png', png())] });
    const two = await remember({ content: '둘', attachments: [{ path: 'a.png' }] });
    expect(one.memory_id).not.toBe(two.memory_id);
    expect([rows(db).length, copies().length]).toEqual([2, 1]);
    forget(db, one.memory_id);
    await runAttachmentPurge(db);
    expect([rows(db).length, copies().length]).toEqual([1, 1]);
    forget(db, two.memory_id);
    await runAttachmentPurge(db);
    expect([rows(db), copies()]).toEqual([[], []]);
  });

  it('소리는 받아쓰기 사본과 복사본을 따로 두고 둘 다 원본과 같다', async () => {
    mementoConfig.sttCommand = STT;
    const sound = wav(2, 3);
    const result = await remember({ content: '회의', attachments: [put('a.wav', sound), put('b.png', png())] });
    expect(result.attachments.map((a: any) => [a.kind, a.stored])).toEqual([['audio', true], ['image', true]]);
    expect(origins(result.memory_id)[0]).toMatchObject({ kind: 'audio', stored: true });
    expect(shaOf(readFileSync(copyOf(sound, 'wav')))).toBe(shaOf(sound));
    const spool = path.join(base, 'data', 'tmp', 'stt-spool');
    expect(filesUnder(spool).map((f) => shaOf(readFileSync(path.join(spool, f))))).toEqual([shaOf(sound)]);
    expect(rows(db).map((r) => r.media_type).sort()).toEqual(['audio/wav', 'image/png']);
    expect(stages()).toEqual([]);
  });

  it('보관 상한을 넘는 파일은 기억을 만들고 stored: false 와 까닭을 싣는다. 함께 온 작은 파일은 둔다', async () => {
    mementoConfig.attachmentStoreMaxBytes = MIB;
    mementoConfig.sttCommand = STT;
    const result = await remember({ content: '큰 것', attachments: [put('big.png', png(1, MIB)), put('small.png', png()), put('long.wav', wav(70))] });
    const notice = '파일이 보관 상한보다 커서 복사본을 만들지 않았습니다. 원본은 받는 폴더에 있습니다';
    expect(result.attachments.map((a: any) => [a.stored, a.stored_notice])).toEqual([[false, notice], [true, undefined], [false, notice]]);
    expect(origins(result.memory_id).map((a) => a.stored)).toEqual([false, true, false]);
    expect([copies().length, rows(db).length, stages()]).toEqual([1, 1, []]);
  });

  it('소리가 읽는 동안 자라 보관 상한을 넘으면 읽은 바이트로 다시 보아 복사본을 두지 않는다', async () => {
    mementoConfig.attachmentStoreMaxBytes = MIB;
    mementoConfig.sttCommand = STT;
    put('a.wav', wav(64));
    disk.onWrite = () => {
      disk.onWrite = null;
      appendFileSync(path.join(inbox, 'a.wav'), Buffer.alloc(MIB));
    };
    const result = await remember({ content: '회의', attachments: [{ path: 'a.wav' }] });
    expect(result.attachments[0].size_bytes).toBeGreaterThan(MIB);
    expect(result.attachments[0].stored).toBe(false);
    expect([copies(), rows(db), stages()]).toEqual([[], [], []]);
  });

  it('복사하는 사이 원본이 바뀌어도 복사본은 기억에 적힌 sha256 과 같다', async () => {
    mementoConfig.sttCommand = STT;
    put('a.wav', wav(200, 1));
    disk.onWrite = () => {
      disk.onWrite = null;
      writeFileSync(path.join(inbox, 'a.wav'), wav(200, 2));
    };
    const result = await remember({ content: '회의', attachments: [{ path: 'a.wav' }] });
    const [sha] = result.attachments.map((a: any) => a.sha256);
    expect([shaOf(wav(200, 1)), shaOf(wav(200, 2))]).not.toContain(sha);
    expect(result.attachments[0].stored).toBe(true);
    expect(shaOf(readFileSync(path.join(root, copies()[0]!)))).toBe(sha);
  });

  it('도구 기록에서 보관 폴더의 파일을 연 자취도 첨부로 센다', () => {
    expect(opensInboxFile(JSON.stringify({ file_path: path.join(root, 'f'.repeat(32), 'ab', `${'ab'.repeat(32)}.png`) }))).toBe(true);
    expect(opensInboxFile(JSON.stringify({ command: `ls ${root}` }))).toBe(false);
    mementoConfig.attachmentStoreDir = '/srv/copies';
    expect(opensInboxFile(JSON.stringify({ file_path: '/srv/copies/x/ab/abcd.pdf' }))).toBe(true);
  });

  it('DB 경로에 링크가 끼면 실제 DB 옆의 복사본을 연 자취도 센다', async () => {
    symlinkSync(path.join(base, 'data'), path.join(base, 'link'));
    mementoConfig.dbPath = path.join(base, 'link', 'memory.db');
    await remember({ content: '가게', attachments: [put('a.png', png())] });
    expect(opensInboxFile(JSON.stringify({ file_path: copyOf(png(), 'png') }))).toBe(true);
    expect(opensInboxFile(JSON.stringify({ file_path: path.join(base, 'link', 'attachments', 'x', 'ab', 'abcd.png') }))).toBe(true);
  });
});

describe('보관을 켠 설치: 보관 폴더를 지정함', () => {
  it('지정한 보관 폴더의 파일을 연 자취도 같은 규칙으로 센다', async () => {
    const copiesDir = path.join(base, 'copies');
    mkdirSync(path.join(base, 'bulk'), { mode: 0o700 });
    symlinkSync(path.join(base, 'bulk'), copiesDir);
    mementoConfig.attachmentStoreDir = copiesDir;
    const opens = (...parts: string[]) => opensInboxFile(JSON.stringify({ file_path: path.join(base, ...parts) }));
    expect([opens('copies', 'f', 'ab', 'x.png'), opens('bulk', 'f', 'ab', 'x.png'), opens('other', 'f', 'ab', 'x.png')]).toEqual([true, true, false]);
    mementoConfig.attachmentStoreDir = path.join(base, 'not-yet');
    expect([opens('not-yet', 'f', 'ab', 'x.png'), opens('bulk', 'f', 'ab', 'x.png')]).toEqual([true, false]);
  });

  it('보관 폴더의 실제 경로는 한 번만 조회하고, 아직 없던 폴더는 생긴 뒤에 다시 조회한다', () => {
    const copiesDir = path.join(base, 'copies');
    mementoConfig.attachmentStoreDir = copiesDir;
    const opensBulk = () => opensInboxFile(JSON.stringify({ file_path: path.join(base, 'bulk', 'f', 'ab', 'x.png') }));
    expect(opensBulk()).toBe(false);
    mkdirSync(path.join(base, 'bulk'), { mode: 0o700 });
    symlinkSync(path.join(base, 'bulk'), copiesDir);
    expect(opensBulk()).toBe(true);
    rmSync(copiesDir);
    expect(opensBulk()).toBe(true);
  });
});

describe('보관을 켠 설치: 다시 보냄', () => {
  it.each(['episodic', 'semantic'])('%s: 같은 요청을 다시 보내거나 한꺼번에 보내도 기억, 행, 파일이 하나다', async (type) => {
    const attachments = [put('a.png', png()), put('b.pdf', pdf())];
    const both = await Promise.all([1, 2].map(() => remember({ type, content: '가게', attachments })));
    const third = await remember({ type, content: '가게', attachments });
    expect(new Set([...both, third].map((r) => r.memory_id)).size).toBe(1);
    expect(third.reconfirmed).toBeDefined();
    expect(third.attachments.map((a: any) => a.stored)).toEqual([true, true]);
    expect([memories().length, rows(db).length, copies().length, stages()]).toEqual([1, 2, 2, []]);
  });

  it('그림 설명을 맡은 같은 요청도 하나이고, 지운 복사본을 다시 놓는다', async () => {
    mementoConfig.imageDescribeCommand = DESCRIBE;
    const first = await remember({ content: '가게', attachments: [put('a.png', png())] });
    rmSync(copyOf(png(), 'png'));
    const again = await remember({ content: '가게', attachments: [{ path: 'a.png' }] });
    expect(again.reconfirmed.memory_id).toBe(first.memory_id);
    expect(again.attachments[0].stored).toBe(true);
    expect([memories().length, rows(db).length, copies().length, jobCount()]).toEqual([1, 1, 1, [0, 1]]);
  });

  it.each([['그림 설명 없음', undefined], ['그림 설명 있음', DESCRIBE]])('%s: 보관을 켜기 전 기억에 다시 보내면 행이 생기고 옛 기록이 stored 가 된다', async (_name, command) => {
    mementoConfig.imageDescribeCommand = command;
    mementoConfig.attachmentStoreMaxBytes = 0;
    const before = await remember({ content: '가게', attachments: [put('a.png', png())] });
    expect(origins(before.memory_id)[0]).not.toHaveProperty('stored');
    mementoConfig.attachmentStoreMaxBytes = 200 * MIB;
    const after = await remember({ content: '가게', attachments: [{ path: 'a.png' }] });
    expect(after).toMatchObject({ memory_id: before.memory_id, attachments: [{ stored: true }] });
    expect(rows(db)).toMatchObject([{ memory_id: before.memory_id, sha256: shaOf(png()) }]);
    expect(origins(before.memory_id)).toMatchObject([{ path: 'a.png', stored: true }]);
  });

  it('상한을 낮춘 뒤 같은 파일을 다시 보내도 앞서 둔 복사본이 있으면 stored 다', async () => {
    const big = png(1, 2 * MIB);
    await remember({ content: '가게', attachments: [put('a.png', big)] });
    mementoConfig.attachmentStoreMaxBytes = MIB;
    const again = await remember({ content: '가게', attachments: [{ path: 'a.png' }] });
    expect(again.reconfirmed).toBeDefined();
    expect(again.attachments[0].stored).toBe(true);
    expect(again.attachments[0]).not.toHaveProperty('stored_notice');
  });

  it('같은 소리는 복사본을 새로 두지 않고, 응답의 stored 는 걸린 기억에 복사본이 있는지다', async () => {
    mementoConfig.sttCommand = STT;
    const [a, b] = [put('a.wav', wav(1, 1)), put('b.wav', wav(1, 2))];
    await Promise.all([1, 2].map(() => remember({ content: '회의', attachments: [a] })));
    expect([memories().length, rows(db).length, copies().length, jobCount()]).toEqual([1, 1, 1, [1, 0]]);
    expect((await remember({ content: '다른 말', attachments: [a] })).deduplicated.stored).toBe(true);
    mementoConfig.attachmentStoreMaxBytes = 0;
    await remember({ content: '끄고', attachments: [b] });
    mementoConfig.attachmentStoreMaxBytes = 200 * MIB;
    expect((await remember({ content: '켜고', attachments: [b] })).deduplicated.stored).toBe(false);
    expect([rows(db).length, copies().length, stages()]).toEqual([1, 1, []]);
  });

  describe('하위 폴더 이름이 바뀐 뒤', () => {
    const renameFolder = () => db.prepare('UPDATE attachment_store_id SET id = ?').run('f'.repeat(32));

    it('같은 소리의 stored 는 옛 하위 폴더의 복사본을 보고, 행과 파일은 그대로 둔다', async () => {
      mementoConfig.sttCommand = STT;
      await remember({ content: '회의', attachments: [put('a.wav', wav(1, 1))] });
      const [file, before, kept] = [copyOf(wav(1, 1), 'wav'), rows(db), copies()];
      renameFolder();
      expect(copyOf(wav(1, 1), 'wav')).not.toBe(file);
      expect((await remember({ content: '다른 말', attachments: [{ path: 'a.wav' }] })).deduplicated.stored).toBe(true);
      expect([rows(db), copies(), stages()]).toEqual([before, kept, []]);
      rmSync(file);
      expect((await remember({ content: '또 다른 말', attachments: [{ path: 'a.wav' }] })).deduplicated.stored).toBe(false);
    });

    it('보관 폴더 설정만 옮겨 복사본이 거기 없으면 같은 소리의 stored 는 false 다', async () => {
      mementoConfig.sttCommand = STT;
      await remember({ content: '회의', attachments: [put('a.wav', wav(1, 1))] });
      mementoConfig.attachmentStoreDir = path.join(base, 'data', 'copies');
      expect((await remember({ content: '다른 말', attachments: [{ path: 'a.wav' }] })).deduplicated.stored).toBe(false);
    });

    it('상한보다 커서 이번에 두지 않은 파일도 옛 복사본이 있으면 다시 확인됨의 stored 가 true 다', async () => {
      await remember({ content: '가게', attachments: [put('a.png', png(1, 2 * MIB))] });
      renameFolder();
      mementoConfig.attachmentStoreMaxBytes = MIB;
      const again = await remember({ content: '가게', attachments: [{ path: 'a.png' }] });
      expect(again.reconfirmed).toBeDefined();
      expect(again.attachments[0].stored).toBe(true);
      expect(rows(db)).toHaveLength(1);
    });
  });
});

describe('보관을 켠 설치: 쓰는 동안 여유가 줄어듦', () => {
  it.each([['바닥 아래로 내려가면 거절하고 남기는 것이 없다', 1, false], ['바닥까지면 저장한다', 0, true]])('64MiB 를 넘는 파일을 쓰다 %s', async (_name, short, kept) => {
    mementoConfig.sttCommand = STT;
    mementoConfig.sttMaxSeconds = 14_400;
    const sound = put('a.wav', wav(4300, 1));
    disk.free = 1024 * MIB;
    disk.onWrite = () => { disk.free = 512 * MIB - short; };
    const result = await call({ content: '회의', attachments: [sound] });
    if (kept) expect([payload(result).attachments[0].stored, copies().length, stages()]).toEqual([true, 1, []]);
    else {
      expect(JSON.stringify(result)).toContain('attachment_storage_full');
      expectNothingLeft();
    }
  });
});

describe('보관을 켠 설치: 여유가 모자란 뒤 다시 보냄', () => {
  const FULL = 'attachment_storage_full';
  const NO_ROOM = 512 * MIB - 1;

  it.each(['episodic', 'semantic'])('%s: 이미 보관한 그림은 앞 기억을 돌려받는다', async (type) => {
    const attachments = [put('a.png', png()), put('b.pdf', pdf())];
    const first = await remember({ type, content: '가게', attachments });
    disk.free = NO_ROOM;
    const again = await remember({ type, content: '가게', attachments });
    expect(again.reconfirmed.memory_id).toBe(first.memory_id);
    expect(again.attachments.map((a: any) => a.stored)).toEqual([true, true]);
    expect([memories().length, rows(db).length, copies().length, stages()]).toEqual([1, 2, 2, []]);
  });

  it('이미 보관한 파일을 새 기억에 붙이면 파일 없이 행만 는다', async () => {
    await remember({ content: '가게', attachments: [put('a.png', png())] });
    disk.free = NO_ROOM;
    const other = await remember({ content: '다른 가게', attachments: [{ path: 'a.png' }] });
    expect(other.attachments[0].stored).toBe(true);
    expect([rows(db).map((r) => r.memory_id).includes(other.memory_id), rows(db).length, copies().length]).toEqual([true, 2, 1]);
  });

  it('이미 보관한 소리는 받아쓰기 사본도 쓰지 않고 앞 기억을 돌려받는다', async () => {
    mementoConfig.sttCommand = STT;
    const sound = put('a.wav', wav(1, 1));
    const first = await remember({ content: '회의', attachments: [sound] });
    disk.free = NO_ROOM;
    disk.failWrite = { path: 'stt-spool', code: 'ENOSPC' };
    const again = await remember({ content: '회의', attachments: [sound] });
    expect(again).toMatchObject({ memory_id: first.memory_id, deduplicated: { stored: true } });
    expect([memories().length, rows(db).length, copies().length, jobCount(), stages()]).toEqual([1, 1, 1, [1, 0], []]);
  });

  it('소리의 기억이 지워져 새 기억을 만들 때도 남은 파일을 쓴다', async () => {
    mementoConfig.sttCommand = STT;
    const sound = put('a.wav', wav(1, 1));
    const first = await remember({ content: '회의', attachments: [sound] });
    forget(db, first.memory_id);
    disk.free = NO_ROOM;
    const again = await remember({ content: '회의', attachments: [sound] });
    expect(again.memory_id).not.toBe(first.memory_id);
    expect(again.attachments[0].stored).toBe(true);
    expect([rows(db).length, copies().length, stages()]).toEqual([2, 1, []]);
  });

  it('새 파일이 섞이면 새 파일의 크기만 여유와 견준다', async () => {
    await remember({ content: '가게', attachments: [put('a.png', png())] });
    const attachments = [{ path: 'a.png' }, put('b.png', png(9, 100))];
    disk.free = 512 * MIB + png(9, 100).length - 1;
    expect((await call({ content: '둘', attachments })).error).toBe(FULL);
    expect([memories().length, rows(db).length, copies().length, stages()]).toEqual([1, 1, 1, []]);
    disk.free += 1;
    expect((await remember({ content: '둘', attachments })).attachments.map((a: any) => a.stored)).toEqual([true, true]);
    expect([rows(db).length, copies().length]).toEqual([3, 2]);
  });

  it('크기만 같은 새 파일은 거절한다', async () => {
    await remember({ content: '가게', attachments: [put('a.png', png(1))] });
    disk.free = NO_ROOM;
    convertAttachment.mockClear();
    expect((await call({ content: '새 그림', attachments: [put('b.png', png(2))] })).error).toBe(FULL);
    expect(convertAttachment).not.toHaveBeenCalled();
    expect([memories().length, rows(db).length, copies().length, stages()]).toEqual([1, 1, 1, []]);
  });

  it('여유를 본 뒤 원본이 바뀌면 거절한다', async () => {
    await remember({ content: '가게', attachments: [put('a.png', png(1)), put('b.png', png(2))] });
    disk.free = NO_ROOM;
    convertAttachment.mockImplementationOnce(async () => {
      writeFileSync(path.join(inbox, 'b.png'), png(3));
      return { text: '글', converter: 'ocr:fake' };
    });
    expect((await call({ content: '둘', attachments: [{ path: 'a.png' }, { path: 'b.png' }] })).error).toBe(FULL);
    expect([memories().length, rows(db).length, copies().length, stages()]).toEqual([1, 2, 2, []]);
  });

  it.each([
    ['행', () => db.prepare('DELETE FROM memory_attachment').run()],
    ['파일', () => rmSync(copyOf(png(), 'png'))],
  ])('여유를 본 뒤 보관한 %s 이 사라지면 거절하고 새 기억을 만들지 않는다', async (_what, vanish) => {
    await remember({ content: '가게', attachments: [put('a.png', png())] });
    disk.free = NO_ROOM;
    convertAttachment.mockImplementationOnce(async () => {
      vanish();
      return { text: '글', converter: 'ocr:fake' };
    });
    expect((await call({ content: '다른 가게', attachments: [{ path: 'a.png' }] })).error).toBe(FULL);
    expect([memories().length, stages()]).toEqual([1, []]);
  });
});

describe('보관을 켠 설치: 실패하면 아무것도 남지 않는다', () => {
  const FULL = 'attachment_storage_full';
  const image = () => [put('a.png', png()), put('b.pdf', pdf())];
  const sound = () => {
    mementoConfig.sttCommand = STT;
    return [put('a.wav', wav(1)), put('b.png', png())];
  };

  it.each([['그림', image], ['소리', sound]])('%s: 시작 전 여유가 바닥보다 작아지면 쓰지 않는다', async (_name, attachments) => {
    const list = attachments();
    const total = list.reduce((sum, a) => sum + readFileSync(path.join(inbox, a.path)).length, 0);
    disk.free = 512 * MIB + total - 1;
    expect((await call({ content: 'x', attachments: list })).error).toBe(FULL);
    expect(existsSync(root)).toBe(false);
    expect(convertAttachment).not.toHaveBeenCalled();
    expectNothingLeft();
    disk.free += 1;
    expect((await call({ content: 'x', attachments: list })).error).toBeUndefined();
    expect(rows(db)).toHaveLength(2);
  });

  it.each([['그림', image], ['소리', sound]])('%s: 복사본을 쓰다 디스크가 차거나 오류가 나면 되돌린다', async (_name, attachments) => {
    const list = attachments();
    for (const [code, expected] of [['ENOSPC', FULL], ['EDQUOT', FULL], ['EIO', 'attachment_conversion_failed']]) {
      disk.failWrite = { path: `attachments${path.sep}tmp`, code: code! };
      expect((await call({ content: 'x', attachments: list })).error).toBe(expected);
      expectNothingLeft();
    }
  });

  it('받아쓰기 사본을 쓰다 디스크가 차도 같은 답이고 아무것도 남지 않는다', async () => {
    const list = sound();
    disk.failWrite = { path: 'stt-spool', code: 'ENOSPC' };
    expect((await call({ content: 'x', attachments: list })).error).toBe(FULL);
    expectNothingLeft();
  });

  it('둘째 첨부의 변환이 실패하면 첫 첨부의 임시 파일도 지운다', async () => {
    convertAttachment.mockResolvedValueOnce({ text: '글', converter: 'ocr:fake' }).mockRejectedValueOnce(new Error('boom'));
    expect((await call({ content: 'x', attachments: image() })).error).toBe('attachment_conversion_failed');
    expectNothingLeft();
  });

  it.each([['그림', image], ['소리', sound]])('%s: DB 가 디스크를 다 쓰면 제자리에 놓은 파일까지 되돌린다', async (_name, attachments) => {
    const list = attachments();
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec(`CREATE TRIGGER full_disk AFTER INSERT ON memory_attachment WHEN (SELECT count(*) FROM memory_attachment) = 2 BEGIN
      INSERT INTO filler SELECT zeroblob(1000000) FROM memory_attachment; END; CREATE TABLE filler (b BLOB)`);
    const pages = db.pragma('page_count', { simple: true }) as number;
    db.pragma(`max_page_count = ${pages + 60}`);
    expect((await call({ content: 'x', attachments: list })).error).toBe(FULL);
    expectNothingLeft();
    db.pragma(`max_page_count = ${pages + 100_000}`);
    expect((await call({ content: 'x', attachments: list })).error).toBeUndefined();
    expect([rows(db).length, copies().length]).toEqual([2, 2]);
  });

  it('다시 확인된 기억에 놓다가 DB 가 디스크를 다 써도 옛 기억만 그대로 남는다', async () => {
    mementoConfig.attachmentStoreMaxBytes = 0;
    await remember({ content: '가게', attachments: [put('a.png', png())] });
    const before = memories();
    mementoConfig.attachmentStoreMaxBytes = 200 * MIB;
    db.exec('CREATE TRIGGER full_disk AFTER INSERT ON memory_attachment BEGIN INSERT INTO filler VALUES (zeroblob(1000000)); END; CREATE TABLE filler (b BLOB)');
    db.pragma(`max_page_count = ${(db.pragma('page_count', { simple: true }) as number) + 60}`);
    expect((await call({ content: '가게', attachments: [{ path: 'a.png' }] })).error).toBe(FULL);
    expect(memories()).toEqual(before);
    expect([rows(db), copies(), stages()]).toEqual([[], [], []]);
  });

  it('같은 소리를 찾다가 DB 가 디스크를 다 써도 같은 답이고 아무것도 남지 않는다', async () => {
    const list = [sound()[0]!];
    mementoConfig.attachmentStoreMaxBytes = 0;
    await remember({ content: '회의', attachments: list });
    mementoConfig.attachmentStoreMaxBytes = 200 * MIB;
    const before = memories();
    // 받아쓴 글이 없는 done 표지는 찾는 트랜잭션이 cancelled 로 바꾼다
    db.exec(`UPDATE attachment_transcription_job SET state = 'done'; CREATE TABLE filler (b BLOB);
      CREATE TRIGGER full_disk AFTER UPDATE ON attachment_transcription_job BEGIN INSERT INTO filler VALUES (zeroblob(1000000)); END`);
    db.pragma(`max_page_count = ${(db.pragma('page_count', { simple: true }) as number) + 60}`);
    expect((await call({ content: '다시', attachments: list })).error).toBe(FULL);
    expect([memories(), rows(db), copies(), stages()]).toEqual([before, [], [], []]);
  });

  it('전부터 있던 행 없는 파일은 덮은 호출이 실패해도 남는다', async () => {
    const first = await remember({ content: '가게', attachments: [put('a.png', png())] });
    db.prepare('DELETE FROM memory_attachment').run();
    forget(db, first.memory_id);
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON memory_attachment BEGIN SELECT RAISE(ABORT, 'no'); END");
    await expect(call({ content: '다시', attachments: [{ path: 'a.png' }] })).rejects.toThrow();
    expect([memories(), rows(db), copies().length, stages()]).toEqual([[], [], 1, []]);
  });

  it('근접 중복을 거절하는 설치는 거절한 호출의 임시 파일을 지운다', async () => {
    const first = await remember({ content: '가게', attachments: [put('a.png', png())] });
    mementoConfig.rememberDedupMode = 'strict';
    findNearDuplicateCandidates.mockResolvedValueOnce({ candidates: [{ id: first.memory_id, similarity: 0.99, lexical_overlap: 0.9 }], truncated: false, contents: new Map() });
    const refused = await call({ content: '가게다', attachments: [put('b.png', png(9))] });
    expect(JSON.stringify(refused)).toContain('NEAR_DUPLICATE');
    expect([memories().length, rows(db).length, copies().length, stages()]).toEqual([1, 1, 1, []]);
  });

  it('보관 폴더가 링크면 그 너머에 쓰지 않는다', async () => {
    const elsewhere = path.join(base, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, root);
    expect((await call({ content: 'x', attachments: image() })).error).toBe('attachment_conversion_failed');
    expect([memories(), rows(db), filesUnder(elsewhere)]).toEqual([[], [], []]);
  });
});

describe('보관을 켠 설치: 다른 쓰기와 겹침', () => {
  it('열린 트랜잭션이 끝나기를 기다려, 그 트랜잭션이 되돌려져도 기억과 복사본이 남는다', async () => {
    db.exec('BEGIN IMMEDIATE');
    const saving = remember({ content: '가게', attachments: [put('a.png', png())] });
    await vi.waitFor(() => expect(stages()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(rows(db)).toEqual([]);
    db.exec('ROLLBACK');
    expect((await saving).attachments[0].stored).toBe(true);
    expect([memories().length, rows(db).length, copies().length]).toEqual([1, 1, 1]);
  });

  it('놓은 뒤 커밋이 잠금에 밀려 다시 돌아도 기억, 행, 파일이 하나다', async () => {
    const real = DatabaseUtils.runTransaction.bind(DatabaseUtils);
    let failed = false;
    vi.spyOn(DatabaseUtils, 'runTransaction').mockImplementation(((target: Database.Database, fn: () => unknown, ...rest: number[]) =>
      real(target, (async () => {
        const out = await fn();
        if (!failed && rows(db).length > 0) {
          failed = true;
          throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
        }
        return out;
      }) as never, ...rest)) as never);
    const result = await remember({ content: '가게', attachments: [put('a.png', png())] });
    expect(failed).toBe(true);
    expect(rows(db)).toMatchObject([{ memory_id: result.memory_id }]);
    expect([memories().length, copies().length, stages()]).toEqual([1, 1, []]);
  });
});

describe('보관을 켠 설치: 도구 설명', () => {
  const coreChars = (remember: RememberTool) => getExposedTools('core').reduce((sum, tool) => {
    const def = tool.name === 'remember' ? remember.getDefinition() : tool;
    return sum + JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema }).length;
  }, 0);

  it.each([false, true].flatMap((stt) => [false, true].flatMap((describeOn) => [false, true].map((pages) => [stt, describeOn, pages] as const))))(
    '받아쓰기 %s, 그림 설명 %s, 쪽 글자 읽기 %s: 원본을 보관하지 않는다는 말이 없고 core 합계가 7,500자 안이다',
    (stt, describeOn, pages) => {
      Object.assign(mementoConfig, { sttCommand: stt ? STT : undefined, imageDescribeCommand: describeOn ? DESCRIBE : undefined, attachmentPdfOcrMaxPages: pages ? 12 : 0 });
      const tool = new RememberTool();
      const { description } = (tool.getDefinition().inputSchema as { properties: { attachments: { description: string } } }).properties.attachments;
      expect(description).not.toContain('원본은 보관하지 않아');
      expect(description).toContain('복사본을 두고 기억이 지워지면(자동 정리도) 함께 지운다. 오래 둘 파일은 받는 폴더에 두라. 본문은');
      expect(coreChars(tool)).toBeLessThanOrEqual(7500);
    },
  );
});
