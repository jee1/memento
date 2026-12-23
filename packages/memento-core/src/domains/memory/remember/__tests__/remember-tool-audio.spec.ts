/**
 * remember 의 소리 첨부 받기 (#1937 단계 4, spec 19.1, 19.4, 16 의 단계 4 시험 중 PR 2 몫).
 * 실제 받는 폴더, 실제 사본 폴더, 파일 DB(schema.sql). 받아쓰기 일꾼은 가짜 handle 이고 그림 변환은 가짜로 바꾼다.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { getExposedTools } from '../../../../tools/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { AttachmentError } from '../../attachment/attachment-errors.js';
import { attachmentViewsForOrigins } from '../../attachment/attachment-read-view.js';
import { attachmentLocationLines } from '../../tools/attachment-locations.js';
import { sttConverterOf } from '../../attachment/attachment-stt-converter.js';
import { insertTranscriptionJob } from '../../attachment/attachment-transcription-job.js';
import { transcribingMemoryIds } from '../../attachment/attachment-transcription-scope.js';
import { persistAudioMemory, type AudioJobPlan } from '../remember-tool-audio.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';
import { DatabaseUtils } from '../../../../shared/utils/database.js';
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

const COMMAND = ['/opt/stt/bin/python', '/opt/stt/stt.py'];
const CONVERTER = sttConverterOf(COMMAND);
const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(64, 7)]);

/** 8kHz 모노 16비트 WAV. fill 로 바이트(sha256)를 바꾼다 */
function wav(seconds: number, fill = 0, rate = 8000): Buffer {
  const data = Buffer.alloc(Math.round(rate * seconds) * 2, fill);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let base: string;
let inbox: string;
let spoolRoot: string;
let db: Database.Database;
let wake: ReturnType<typeof vi.fn>;
let context: ToolContext;
const saved = {
  enabled: mementoConfig.attachmentsEnabled,
  inbox: mementoConfig.attachmentInboxDir,
  maxBytes: mementoConfig.attachmentMaxBytes,
  textMax: mementoConfig.attachmentTextMaxChars,
  sttCommand: mementoConfig.sttCommand,
  sttMaxBytes: mementoConfig.sttMaxBytes,
  sttMaxSeconds: mementoConfig.sttMaxSeconds,
  dedupMode: mementoConfig.rememberDedupMode,
  dbPath: process.env.DB_PATH,
};

beforeEach(async () => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-audio-')));
  inbox = path.join(base, 'inbox');
  mkdirSync(inbox);
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  spoolRoot = path.join(base, 'data', 'tmp', 'stt-spool');
  Object.assign(mementoConfig, {
    attachmentsEnabled: true,
    attachmentInboxDir: inbox,
    attachmentMaxBytes: 10 * 1024 * 1024,
    attachmentTextMaxChars: 15_000,
    sttCommand: COMMAND,
    sttMaxBytes: 200 * 1024 * 1024,
    sttMaxSeconds: 1800,
  });
  db = await openFileDb(process.env.DB_PATH);
  wake = vi.fn();
  context = { db, services: { attachmentTranscription: { wake, stop: async () => undefined } } } as unknown as ToolContext;
  findNearDuplicateCandidates.mockClear();
  convertAttachment.mockReset();
  convertAttachment.mockResolvedValue({ text: '그림 속 글', converter: 'ocr:fake' });
});

afterEach(() => {
  Object.assign(mementoConfig, {
    attachmentsEnabled: saved.enabled,
    attachmentInboxDir: saved.inbox,
    attachmentMaxBytes: saved.maxBytes,
    attachmentTextMaxChars: saved.textMax,
    sttCommand: saved.sttCommand,
    sttMaxBytes: saved.sttMaxBytes,
    sttMaxSeconds: saved.sttMaxSeconds,
    rememberDedupMode: saved.dedupMode,
  });
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  db.close();
  rmSync(base, { recursive: true, force: true });
});

function payload(result: Awaited<ReturnType<RememberTool['handle']>>): Record<string, unknown> {
  const text = (result.content?.[0] as { text?: string } | undefined)?.text ?? '{}';
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return (parsed.data as Record<string, unknown> | undefined) ?? parsed;
}

const memories = () => db.prepare('SELECT id, content, origin_source, version, project_id FROM memory_item ORDER BY created_at, id').all() as Array<{
  id: string; content: string; origin_source: string; version: number | null; project_id: string | null;
}>;
const jobs = () => db.prepare('SELECT * FROM attachment_transcription_job ORDER BY created_at, id').all() as Array<Record<string, unknown>>;
const spoolFiles = () => (existsSync(spoolRoot) ? readdirSync(spoolRoot) : []);

function put(name: string, bytes: Buffer): string {
  writeFileSync(path.join(inbox, name), bytes);
  return name;
}

async function remember(params: Record<string, unknown>, ctx: ToolContext = context) {
  return new RememberTool().handle({ type: 'semantic', ...params } as never, ctx);
}

function expectNothingLeft(): void {
  expect(memories()).toHaveLength(0);
  expect(jobs()).toHaveLength(0);
  expect(spoolFiles()).toEqual([]);
}

describe('소리 받기: 꺼짐', () => {
  it('받아쓰기 일꾼이 없으면 소리는 attachment_type_unsupported 와 설정 안내, 사본도 기억도 없다', async () => {
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1)) }] }, { db, services: {} } as ToolContext);
    expect(result.error).toBe('attachment_type_unsupported');
    expect(result.message).toContain('받아쓰기 일꾼이 떠 있지 않아');
    expect(payload(result).attachment_index).toBe(1);
    expectNothingLeft();
  });

  it('명령 설정이 없으면 일꾼이 있어도 받지 않는다', async () => {
    mementoConfig.sttCommand = undefined;
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1)) }] });
    expect(result.error).toBe('attachment_type_unsupported');
    expect(result.message).toContain('MEMENTO_STT_COMMAND');
    expectNothingLeft();
  });

  it('명령 없는 설치에서 HEIC, MP4 는 안내 없는 attachment_type_unsupported 이고 M4A 소리에만 설정 안내가 붙는다', async () => {
    mementoConfig.sttCommand = undefined;
    const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}\0\0\0\0mif1${brand}`, 'latin1'), Buffer.alloc(64)]);
    const off = { db, services: {} } as ToolContext;
    for (const [name, brand] of [['photo.heic', 'heic'], ['photo.avif', 'avif'], ['clip.mp4', 'isom'], ['clip.mov', 'qt  ']] as const) {
      const result = await remember({ content: 'x', attachments: [{ path: put(name, ftyp(brand)) }] }, off);
      expect(result.error).toBe('attachment_type_unsupported');
      expect(result.message).not.toMatch(/MEMENTO_STT_COMMAND|받아쓰기/);
    }
    const voice = await remember({ content: 'x', attachments: [{ path: put('voice.m4a', ftyp('M4A ')) }] }, off);
    expect(voice.message).toContain('MEMENTO_STT_COMMAND');
    expectNothingLeft();
  });

  it('받아쓰기가 없으면 그림 상한은 그대로다(큰 소리 상한으로 열지 않는다)', async () => {
    mementoConfig.attachmentMaxBytes = 32;
    const result = await remember({ content: 'x', attachments: [{ path: put('a.png', PNG) }] }, { db, services: {} } as ToolContext);
    expect(result.error).toBe('attachment_too_large');
    expect(payload(result).limit).toBe('bytes');
  });
});

describe('소리 받기: 받아쓰는 중으로 만들기', () => {
  it('기억 id 와 queued 를 바로 돌려주고, 본문 덩어리, 첨부 기록, 작업 행, 사본을 남기고 일꾼을 깨운다', async () => {
    const bytes = wav(2, 1);
    const description = '회의 녹음\n받아쓰기: 실패(가짜)\n받아쓰기(stt:가짜#0):';
    const result = await remember({ content: '주간 회의', attachments: [{ path: put('meet.wav', bytes), description }] });
    expect(result.error).toBeUndefined();
    const data = payload(result);
    expect(data.embedding_pending).toBe(true);
    expect(data.attachments).toEqual([{
      index: 1, kind: 'audio', sha256: sha256(bytes), size_bytes: bytes.length, duration_ms: 2000,
      converter: CONVERTER, transcription: 'queued', description_chars: description.length,
    }]);
    const [row] = memories();
    expect(row!.id).toBe(data.memory_id);
    expect(row!.content).toBe([
      '주간 회의',
      '',
      '[첨부 1: 소리, 원본은 받는 폴더에]',
      '호출자 설명:',
      '회의 녹음',
      '> 받아쓰기: 실패(가짜)',
      '> 받아쓰기(stt:가짜#0):',
      '받아쓰기: 받아쓰는 중',
      `원본 sha256: ${sha256(bytes)}`,
    ].join('\n'));
    expect(JSON.parse(row!.origin_source).attachments).toEqual([{
      kind: 'audio', sha256: sha256(bytes), size_bytes: bytes.length, path: 'meet.wav', duration_ms: 2000,
      converter: CONVERTER, caller_description: true, transcription: 'queued',
    }]);
    const [job] = jobs();
    expect(job).toMatchObject({
      memory_id: row!.id, state: 'queued', spool_ext: 'wav', size_bytes: bytes.length, duration_ms: 2000,
      text_budget: 15_000 - description.length, attempts: 0,
    });
    expect(readFileSync(path.join(spoolRoot, `${job!.id as string}.wav`))).toEqual(bytes);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('그림, 소리, 그림을 함께 보내면 호출 안 자리대로 번호를 매기고 남은 글자 예산을 작업 행에 적는다', async () => {
    const bytes = wav(1, 2);
    const result = await remember({
      content: '섞음',
      attachments: [{ path: put('a.png', PNG), description: '첫 그림' }, { path: put('b.wav', bytes) }, { path: put('c.png', Buffer.concat([PNG, Buffer.from('c')])) }],
    });
    expect(result.error).toBeUndefined();
    const data = payload(result);
    expect((data.attachments as Array<{ index: number; kind: string }>).map((a) => [a.index, a.kind])).toEqual([[1, 'image'], [2, 'audio'], [3, 'image']]);
    const content = memories()[0]!.content;
    const heads = content.split('\n').filter((line) => line.startsWith('[첨부 '));
    expect(heads).toEqual(['[첨부 1: 그림, 원본은 받는 폴더에]', '[첨부 2: 소리, 원본은 받는 폴더에]', '[첨부 3: 그림, 원본은 받는 폴더에]']);
    const origin = JSON.parse(memories()[0]!.origin_source).attachments as Array<{ kind: string; path: string }>;
    expect(origin.map((o) => o.path)).toEqual(['a.png', 'b.wav', 'c.png']);
    expect(jobs()[0]!.text_budget).toBe(15_000 - '첫 그림'.length - '그림 속 글'.length * 2);
  });

  it('MEMENTO_ATTACHMENT_MAX_BYTES 보다 큰 소리는 형식 판별 뒤 소리 상한으로 받고, 같은 상한을 넘는 그림은 거절한다', async () => {
    mementoConfig.attachmentMaxBytes = 1024;
    expect((await remember({ content: '큰 소리', attachments: [{ path: put('big.wav', wav(2, 3)) }] })).error).toBeUndefined();
    const image = await remember({ content: '큰 그림', attachments: [{ path: put('big.png', Buffer.concat([PNG, Buffer.alloc(2048)])) }] });
    expect(image.error).toBe('attachment_too_large');
    expect(payload(image).limit).toBe('bytes');
    expect(memories()).toHaveLength(1);
  });
});

describe('소리 받기: 상한 (기억도 작업도 사본도 없음)', () => {
  it('크기 상한', async () => {
    mementoConfig.sttMaxBytes = 1024;
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1)) }] });
    expect(result.error).toBe('attachment_too_large');
    expect(payload(result).limit).toBe('bytes');
    expectNothingLeft();
  });

  it('길이 상한(audio_seconds)', async () => {
    mementoConfig.sttMaxSeconds = 1;
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(2)) }] });
    expect(result.error).toBe('attachment_too_large');
    expect(payload(result).limit).toBe('audio_seconds');
    expectNothingLeft();
  });

  it('한 호출에 소리 둘(audio_per_call)', async () => {
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1, 1)) }, { path: put('b.wav', wav(1, 2)) }] });
    expect(result.error).toBe('attachment_too_large');
    expect(payload(result)).toMatchObject({ limit: 'audio_per_call', attachment_index: 2 });
    expectNothingLeft();
  });

  it('대기열 11번째(attachment_busy)', async () => {
    for (let i = 0; i < 10; i++) {
      insertTranscriptionJob(db, {
        id: `seed${i}`, memoryId: `m${i}`, sha256: String(i).repeat(64), spoolExt: 'wav', sizeBytes: 1, durationMs: 1000, textBudget: 1, createdAt: new Date().toISOString(),
      });
    }
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1)) }] });
    expect(result.error).toBe('attachment_busy');
    expect(memories()).toHaveLength(0);
    expect(jobs()).toHaveLength(10);
    expect(spoolFiles()).toEqual([]);
  });

  it('작업 행이 아직 없는 사본(뜨는 중, 커밋 전)까지 10개면 attachment_busy', async () => {
    await remember({ content: '첫 사본', attachments: [{ path: put('first.wav', wav(1, 20)) }] });
    db.prepare('DELETE FROM attachment_transcription_job').run();
    for (let i = 0; i < 9; i++) writeFileSync(path.join(spoolRoot, `00000000-0000-4000-8000-00000000000${i}.wav`), 'x');
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1, 21)) }] });
    expect(result.error).toBe('attachment_busy');
    expect(spoolFiles()).toHaveLength(10);
  });

  it('길이를 읽지 못하는 소리(머리가 잘린 WAV)는 attachment_type_unsupported', async () => {
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1).subarray(0, 30)) }] });
    expect(result.error).toBe('attachment_type_unsupported');
    expectNothingLeft();
  });

  it('소리와 그림을 함께 보내 그림 변환이 실패하면 기억, 작업, 사본이 없다(전부 아니면 없음)', async () => {
    convertAttachment.mockRejectedValue(new AttachmentError('attachment_conversion_empty'));
    const result = await remember({ content: 'x', attachments: [{ path: put('a.wav', wav(1)) }, { path: put('b.png', PNG) }] });
    expect(result.error).toBe('attachment_conversion_empty');
    expect(payload(result).attachment_index).toBe(2);
    expectNothingLeft();
  });
});

describe('소리 받기: 같은 소리', () => {
  it('같은 owner, 프로젝트의 같은 소리는 새 기억, 작업, 사본 없이 그 기억 id 와 deduplicated, unsaved 를 돌려주고 함께 보낸 그림을 바꾸지 않는다', async () => {
    const bytes = wav(1, 4);
    const first = payload(await remember({ content: '처음', attachments: [{ path: put('a.wav', bytes) }] }));
    const before = memories();
    const again = await remember({
      type: 'episodic', content: '다시', tags: ['t'], privacy_scope: 'team',
      attachments: [{ path: put('copy.wav', bytes) }, { path: put('b.png', PNG) }],
    });
    expect(again.error).toBeUndefined();
    const data = payload(again);
    expect(data.memory_id).toBe(first.memory_id);
    expect(data.deduplicated).toEqual({ reason: 'same_audio', type: 'semantic', transcription: 'queued', privacy_scope: 'private' });
    expect(data.unsaved).toEqual(['content', 'tags', 'privacy_scope', 'attachments']);
    expect(data.message).toContain('덧붙일 글은 이 memory_id 로 갱신하십시오');
    expect(convertAttachment).not.toHaveBeenCalled();
    expect(memories()).toEqual(before);
    expect(jobs()).toHaveLength(1);
    expect(spoolFiles()).toHaveLength(1);
  });

  it('같은 소리를 동시에 두 번 보내도 작업은 하나', async () => {
    const bytes = wav(1, 5);
    const results = await Promise.all([
      remember({ content: '하나', attachments: [{ path: put('a.wav', bytes) }] }),
      remember({ content: '둘', attachments: [{ path: put('b.wav', bytes) }] }),
    ]);
    const datas = results.map(payload);
    expect(datas.filter((d) => d.deduplicated)).toHaveLength(1);
    expect(new Set(datas.map((d) => d.memory_id)).size).toBe(1);
    expect(memories()).toHaveLength(1);
    expect(jobs()).toHaveLength(1);
    expect(spoolFiles()).toHaveLength(1);
  });

  it('다른 트랜잭션이 열려 있으면 그것이 끝난 뒤 따로 커밋한다(합류해서 남의 롤백에 끌려가지 않는다)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const other = DatabaseUtils.runTransaction(db, async () => {
      await gate;
      throw new Error('남의 트랜잭션 실패');
    });
    const pending = remember({ content: '기다림', attachments: [{ path: put('a.wav', wav(1, 22)) }] });
    // 같은 연결이라 합류했다면 커밋 전 행이 보인다. 고친 코드는 남의 트랜잭션이 끝날 때까지 쓰지 않는다
    for (let waited = 0; waited < 1000 && memories().length === 0; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(memories()).toHaveLength(0);
    release();
    await expect(other).rejects.toThrow('남의 트랜잭션 실패');
    const data = payload(await pending);
    expect(data.memory_id).toBeDefined();
    expect(memories()).toHaveLength(1);
    expect(jobs()).toHaveLength(1);
  });

  it('owner 가 없는 호출이 만든 소리를 다른 owner 가 보내도 남의 기억 id 를 받지 않는다(그 반대도)', async () => {
    const bytes = wav(1, 23);
    const anonymous = payload(await remember({ content: 'A', attachments: [{ path: put('a.wav', bytes) }] }, { ...context, agentId: undefined }));
    const other = payload(await remember({ content: 'B', attachments: [{ path: put('b.wav', bytes) }] }, { ...context, agentId: 'agent-b' }));
    expect(other.deduplicated).toBeUndefined();
    expect(other.memory_id).not.toBe(anonymous.memory_id);
    const again = payload(await remember({ content: 'C', attachments: [{ path: put('c.wav', bytes) }] }, { ...context, agentId: undefined }));
    expect(again).toMatchObject({ memory_id: anonymous.memory_id, deduplicated: { reason: 'same_audio' } });
    expect(jobs()).toHaveLength(2);
  });

  it('다른 프로젝트의 같은 소리는 새로 받아쓴다', async () => {
    const bytes = wav(1, 6);
    await remember({ content: 'A', attachments: [{ path: put('a.wav', bytes) }] }, { ...context, projectId: 'pa' });
    const other = payload(await remember({ content: 'B', attachments: [{ path: put('b.wav', bytes) }] }, { ...context, projectId: 'pb' }));
    expect(other.deduplicated).toBeUndefined();
    expect(memories().map((m) => m.project_id)).toEqual(['pa', 'pb']);
    expect(jobs()).toHaveLength(2);
  });

  it('실패한 소리는 다시 받아쓴다', async () => {
    const bytes = wav(1, 7);
    const first = payload(await remember({ content: 'A', attachments: [{ path: put('a.wav', bytes) }] }));
    db.prepare('DELETE FROM attachment_transcription_job').run();
    db.prepare(`UPDATE memory_item SET origin_source = json_set(origin_source, '$.attachments[0].transcription', 'failed') WHERE id = ?`).run(first.memory_id);
    const again = payload(await remember({ content: 'B', attachments: [{ path: put('b.wav', bytes) }] }));
    expect(again.deduplicated).toBeUndefined();
    expect(again.memory_id).not.toBe(first.memory_id);
  });

  it('대기열이 차 있으면 같은 소리여도 attachment_busy', async () => {
    const bytes = wav(1, 8);
    await remember({ content: 'A', attachments: [{ path: put('a.wav', bytes) }] });
    for (let i = 0; i < 9; i++) {
      insertTranscriptionJob(db, {
        id: `seed${i}`, memoryId: `m${i}`, sha256: String(i).repeat(64), spoolExt: 'wav', sizeBytes: 1, durationMs: 1000, textBudget: 1, createdAt: new Date().toISOString(),
      });
    }
    expect((await remember({ content: 'B', attachments: [{ path: put('b.wav', bytes) }] })).error).toBe('attachment_busy');
  });
});

describe('소리 받기: 중복 판정과 병합', () => {
  for (const mode of ['warn', 'strict'] as const) {
    it(`sha256 이 다르고 content 가 같은 두 소리 호출은 다시 확인됨, 병합, 거절 없이 기억 둘(${mode})`, async () => {
      mementoConfig.rememberDedupMode = mode;
      const a = payload(await remember({ type: 'episodic', content: '같은 글', attachments: [{ path: put('a.wav', wav(1, 9)) }] }));
      const b = await remember({ type: 'episodic', content: '같은 글', attachments: [{ path: put('b.wav', wav(1, 10)) }] });
      expect(b.error).toBeUndefined();
      expect(payload(b).reconfirmed).toBeUndefined();
      expect(payload(b).memory_id).not.toBe(a.memory_id);
      expect(memories()).toHaveLength(2);
    });
  }

  it('소리 기억은 본문이 같은 기존 기억(작업 없음)을 다시 확인됨으로 먹지 않고 새 기억과 작업을 만든다', async () => {
    const bytes = wav(1, 24);
    const first = payload(await remember({ type: 'episodic', content: '녹음', attachments: [{ path: put('a.wav', bytes) }] }));
    const body = memories()[0]!.content;
    db.prepare('DELETE FROM attachment_transcription_job').run();
    db.prepare('DELETE FROM memory_item WHERE id = ?').run(first.memory_id);
    const plain = payload(await remember({ type: 'episodic', content: body }));
    expect(memories().map((m) => m.content)).toEqual([body]);
    const audio = payload(await remember({ type: 'episodic', content: '녹음', attachments: [{ path: put('b.wav', bytes) }] }));
    expect(audio.reconfirmed).toBeUndefined();
    expect(audio.memory_id).not.toBe(plain.memory_id);
    expect(audio.attachments).toMatchObject([{ kind: 'audio', transcription: 'queued' }]);
    expect(jobs()).toMatchObject([{ memory_id: audio.memory_id, state: 'queued' }]);
  });

  it('소리 기억은 근접 중복 판정을 건너뛴다(병합, 거절 대상이 되지 않는다)', async () => {
    mementoConfig.rememberDedupMode = 'strict';
    await remember({ type: 'episodic', content: '녹음 아닌 기억' });
    expect(findNearDuplicateCandidates).toHaveBeenCalledTimes(1);
    const audio = await remember({ type: 'episodic', content: '녹음', attachments: [{ path: put('a.wav', wav(1, 25)) }] });
    expect(audio.error).toBeUndefined();
    expect(findNearDuplicateCandidates).toHaveBeenCalledTimes(1);
    expect(jobs()).toHaveLength(1);
  });

  it('열린 트랜잭션이 상한 안에 끝나지 않으면 쓰지 않고 attachment_busy', async () => {
    let release!: () => void;
    const held = DatabaseUtils.runTransaction(db, () => new Promise<void>((resolve) => { release = resolve; }));
    const persist = vi.fn(async () => ({}));
    const plan = { key: { sha256: 'f'.repeat(64), ownerId: null, projectId: null }, unsaved: [] } as unknown as AudioJobPlan;
    await expect(persistAudioMemory(db, plan, persist, null, 50)).rejects.toMatchObject({ code: 'attachment_busy' });
    expect(persist).not.toHaveBeenCalled();
    release();
    await held;
    await expect(persistAudioMemory(db, plan, persist, null, 50)).resolves.toEqual({ stored: {} });
  });

  it('받아쓰는 중인 기억은 다른 호출의 다시 확인됨 대상이 아니고, 끝나면 대상이 된다', async () => {
    const created = payload(await remember({ type: 'episodic', content: '녹음', attachments: [{ path: put('a.wav', wav(1, 11)) }] }));
    const body = memories()[0]!.content;
    const during = payload(await remember({ type: 'episodic', content: body }));
    expect(during.reconfirmed).toBeUndefined();
    expect(during.memory_id).not.toBe(created.memory_id);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'done'`).run();
    db.prepare('DELETE FROM memory_item WHERE id = ?').run(during.memory_id);
    const after = payload(await remember({ type: 'episodic', content: body }));
    expect(after.reconfirmed).toMatchObject({ memory_id: created.memory_id });
  });

  it('transcribingMemoryIds 는 대기, 진행 작업이 있는 기억만 고른다', async () => {
    const a = payload(await remember({ content: 'a', attachments: [{ path: put('a.wav', wav(1, 12)) }] })).memory_id as string;
    const b = payload(await remember({ content: 'b', attachments: [{ path: put('b.wav', wav(1, 13)) }] })).memory_id as string;
    db.prepare(`UPDATE attachment_transcription_job SET state = 'running' WHERE memory_id = ?`).run(a);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'done' WHERE memory_id = ?`).run(b);
    expect([...transcribingMemoryIds(db, [a, b, 'none'])]).toEqual([a]);
  });

  it('받아쓰는 중인 기억은 다른 호출의 사실 단위 자동 병합 대상이 아니고, 끝나면 대상이 된다', async () => {
    mementoConfig.rememberDedupMode = 'warn';
    const created = payload(await remember({ content: '녹음', attachments: [{ path: put('a.wav', wav(1, 14)) }] })).memory_id as string;
    const body = memories()[0]!.content;
    const nearDup = () => findNearDuplicateCandidates.mockResolvedValueOnce({
      candidates: [{ id: created, similarity: 0.99, lexical_overlap: 0.99 }],
      truncated: false,
      contents: new Map([[created, body]]),
    });
    nearDup();
    const during = payload(await remember({ update_mode: 'incremental', content: `${body}\n덧붙인 사실 하나.` }));
    expect(findNearDuplicateCandidates).toHaveBeenCalledTimes(1);
    expect(during.memory_id).not.toBe(created);
    expect(memories().find((m) => m.id === created)?.content).toBe(body);
    db.prepare(`UPDATE attachment_transcription_job SET state = 'done'`).run();
    nearDup();
    const after = payload(await remember({ update_mode: 'incremental', content: `${body}\n덧붙인 사실 둘.` }));
    expect(findNearDuplicateCandidates).toHaveBeenCalledTimes(2);
    expect(after.memory_id).toBe(created);
  });
});

describe('소리 받기: 갱신에는 붙지 않는다', () => {
  const updates: Array<[string, (id: string) => Record<string, unknown>]> = [
    ['memory_id + replace', (id) => ({ memory_id: id, update_mode: 'replace' })],
    ['memory_id + incremental', (id) => ({ memory_id: id, update_mode: 'incremental' })],
    ['memory_id + versioned', (id) => ({ memory_id: id, update_mode: 'versioned' })],
    ['memory_id 없는 incremental(근접 중복 자동 병합)', () => ({ update_mode: 'incremental' })],
    ['expected_version 만', () => ({ expected_version: 1 })],
  ];
  for (const [name, target] of updates) {
    it(`${name} 에 소리를 붙이면 검증 오류이고 본문, version, 작업 행, 사본이 그대로다`, async () => {
      mementoConfig.rememberDedupMode = 'warn';
      const id = payload(await remember({ content: '고칠 기억' })).memory_id as string;
      const before = memories();
      const attachments = [{ path: put('a.png', PNG) }, { path: put('a.wav', wav(1, 30)) }];
      await expect(remember({ ...target(id), content: '고칠 기억 덧붙임', attachments })).rejects.toThrow('attachments 는 새 기억에만 붙입니다');
      expect(memories()).toEqual(before);
      expect(jobs()).toEqual([]);
      expect(spoolFiles()).toEqual([]);
      expect(wake).not.toHaveBeenCalled();
      expect(convertAttachment).not.toHaveBeenCalled();
    });
  }
});

describe('소리 받기: 조회', () => {
  it('recall 첨부 칸과 주입 줄이 받아쓰기 상태 다섯을 보인다', async () => {
    const audio = (sha: string, transcription: string, extra: Record<string, unknown> = {}) =>
      ({ kind: 'audio', sha256: sha, size_bytes: 1, path: `${sha.slice(0, 2)}.wav`, duration_ms: 1000, converter: CONVERTER, caller_description: false, transcription, ...extra });
    const origin = JSON.stringify({
      attachments: [
        audio('a'.repeat(64), 'queued'),
        audio('b'.repeat(64), 'queued'),
        audio('c'.repeat(64), 'done'),
        audio('d'.repeat(64), 'failed', { transcription_error: 'attachment_conversion_timeout' }),
        audio('e'.repeat(64), 'queued'),
        audio('f'.repeat(64), 'failed', { transcription_error: '<script>' }),
      ],
    });
    for (const [sha, state] of [['a', 'queued'], ['b', 'running'], ['c', 'done']] as const) {
      insertTranscriptionJob(db, { id: `j${sha}`, memoryId: 'mem1', sha256: sha.repeat(64), spoolExt: 'wav', sizeBytes: 1, durationMs: 1, textBudget: 1, createdAt: new Date().toISOString() });
      db.prepare('UPDATE attachment_transcription_job SET state = ? WHERE id = ?').run(state, `j${sha}`);
    }
    const views = (await attachmentViewsForOrigins([{ id: 'mem1', originSource: origin }], new Set(['mem1']), db)).get('mem1')!;
    expect(views.map((v) => [v.kind, v.transcription])).toEqual([
      ['audio', { state: 'queued' }],
      ['audio', { state: 'running' }],
      ['audio', { state: 'done' }],
      ['audio', { state: 'failed', error: 'attachment_conversion_timeout' }],
      ['audio', { state: 'cancelled' }],
      ['audio', { state: 'failed' }],
    ]);
    const lines = attachmentLocationLines(3, views);
    expect(lines[1]).toBe(`3번 기억 첨부 2 (없음, 받아쓰는 중): ${JSON.stringify(path.join(inbox, 'bb.wav'))}`);
    expect(lines.map((l) => l.match(/\((.*?)\)/)?.[1])).toEqual([
      '없음, 받아쓰기 대기', '없음, 받아쓰는 중', '없음, 받아쓰기 끝', '없음, 받아쓰기 실패', '없음, 받아쓰기 취소', '없음, 받아쓰기 실패',
    ]);
  });
});

describe('소리 받기: 도구 설명', () => {
  const coreChars = (remember: RememberTool) => getExposedTools('core').reduce((sum, tool) => {
    const def = tool.name === 'remember' ? remember.getDefinition() : tool;
    return sum + JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema }).length;
  }, 0);
  const attachmentsDescription = (tool: RememberTool) =>
    (tool.getDefinition().inputSchema as { properties: { attachments?: { description: string } } }).properties.attachments?.description;

  const updateModeDescription = (tool: RememberTool) =>
    (tool.getDefinition().inputSchema as { properties: { update_mode: { description: string } } }).properties.update_mode.description;

  it('받아쓰기 명령을 정한 설치는 소리 안내를 넣고 단계 2 의 뜻을 지킨 설명을 쓰며 core 정의 합계가 7,500자 안이다', () => {
    const tool = new RememberTool();
    expect(attachmentsDescription(tool)).toBe('받는 폴더 안 그림, PDF, 소리의 상대 경로. 서버가 글을 읽어 넣고, 소리는 기억을 먼저 만든 뒤 받아쓴 글을 몇 분 뒤 넣는다(상태는 recall attachments). 그림이 보이면 보이는 것, 도표의 값과 축, 화면을 description 에. 얼굴로 사람을 특정하지 말라. 원본은 보관하지 않아 기억을 지워도 파일은 남고 옮기거나 지우면 경로가 깨진다. 본문은 설정된 LLM 제공자로 가기도 한다');
    // 괄호 목록은 같은 칸의 enum 과 겹친다
    expect(updateModeDescription(tool)).toBe('갱신 방식. content 는 합치지 않는다');
    expect((tool.getDefinition().inputSchema as { properties: { update_mode: { enum: string[] } } }).properties.update_mode.enum).toEqual(['replace', 'incremental', 'versioned']);
    expect(coreChars(tool)).toBeLessThanOrEqual(7500);
  });

  it('PDF 쪽 글자 읽기를 켠 설치만 오래 걸린다는 말을 더하고 core 정의 합계가 7,500자 안이다', () => {
    const before = mementoConfig.attachmentPdfOcrMaxPages;
    mementoConfig.attachmentPdfOcrMaxPages = 12;
    try {
      const withStt = new RememberTool();
      expect(attachmentsDescription(withStt)).toContain('서버가 글을 읽어 넣고(글 층 없는 PDF 는 쪽마다 몇 초), 소리는');
      expect(coreChars(withStt)).toBeLessThanOrEqual(7500);
      mementoConfig.sttCommand = undefined;
      const withoutStt = new RememberTool();
      expect(attachmentsDescription(withoutStt)).toContain('서버가 글자를 읽어 넣는다(글 층 없는 PDF 는 쪽마다 몇 초). 그림을');
      expect(coreChars(withoutStt)).toBeLessThanOrEqual(7500);
      mementoConfig.attachmentPdfOcrMaxPages = 0;
      expect(attachmentsDescription(new RememberTool())).not.toContain('쪽마다');
    } finally {
      mementoConfig.attachmentPdfOcrMaxPages = before;
    }
  });

  it('명령이 없으면 단계 2 설명 그대로, 기능이 꺼지면 attachments 자체가 없다', () => {
    mementoConfig.sttCommand = undefined;
    expect(attachmentsDescription(new RememberTool())).toBe('첨부 받는 폴더 안 파일(그림, PDF)의 상대 경로. 서버가 글자를 읽어 넣는다. 그림을 볼 수 있으면 description 에 보이는 것, 도표의 값과 축, 화면 상태를 적어라. 얼굴로 사람을 특정해 적지 말라. 원본은 보관하지 않아 기억을 지워도 파일은 남고, 옮기거나 지우면 기억의 경로가 깨진다. 본문은 설정된 LLM 제공자로 가기도 한다');
    expect(updateModeDescription(new RememberTool())).toBe('갱신 방식(replace, incremental, versioned). content 는 합치지 않는다');
    mementoConfig.sttCommand = COMMAND;
    mementoConfig.attachmentsEnabled = false;
    expect(attachmentsDescription(new RememberTool())).toBeUndefined();
  });
});
