/**
 * remember 의 attachments (#1937 단계 2, spec 4, 16). 실제 받는 폴더, 실제 변환 자식(빌드된 dist), 메모리 DB.
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { getExposedTools } from '../../../../tools/index.js';
import type { ToolContext } from '../../../../tools/types.js';
import { splitOutbound } from '../../../../shared/utils/attachment-egress.js';
import { RememberTool } from '../remember-tool.js';
import { AttachmentError, toAttachmentFailureCode } from '../../attachment/attachment-errors.js';
import { TelemetryRepository } from '../../../telemetry/repositories/telemetry-repository.js';
import { TelemetryService } from '../../../telemetry/services/telemetry-service.js';
import { noiseImage, noiseImageWithText } from '../../attachment/__tests__/noise-image.js';
import { openFileDb } from '../../attachment/__tests__/transcription-test-kit.js';

const DIST_CHILD = fileURLToPath(new URL('../../../../../dist/domains/memory/attachment/attachment-convert-child.js', import.meta.url));

vi.mock('../../attachment/attachment-converter.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../attachment/attachment-converter.js')>();
  return {
    ...original,
    convertAttachment: (input: Parameters<typeof original.convertAttachment>[0]) => original.convertAttachment({ ...input, childPath: DIST_CHILD }),
  };
});

const sharp = createRequire(import.meta.url)('sharp') as (input: Buffer | object) => { png(): { toBuffer(): Promise<Buffer> } };

async function textImage(text: string): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="200"><rect width="100%" height="100%" fill="white"/>`
    + `<text x="30" y="120" font-family="DejaVu Sans, Arial, sans-serif" font-size="56" fill="black">${text}</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const blankImage = () => sharp({ create: { width: 400, height: 200, channels: 3, background: '#ffffff' } }).png().toBuffer();

function createDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE memory_item (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, content TEXT NOT NULL, importance REAL DEFAULT 0.5, privacy_scope TEXT DEFAULT 'private',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, last_accessed TIMESTAMP, pinned BOOLEAN DEFAULT FALSE, tags TEXT, source TEXT,
    view_count INTEGER DEFAULT 0, cite_count INTEGER DEFAULT 0, edit_count INTEGER DEFAULT 0, origin_source TEXT, task_goal TEXT, steps TEXT,
    reflection_notes TEXT, workflow_name TEXT, skill_name TEXT, trigger_conditions TEXT, recall_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TIMESTAMP, consolidation_score REAL, g_value REAL, subject TEXT, predicate TEXT, object TEXT,
    triple_extraction_metadata TEXT DEFAULT NULL, version INTEGER NULL, version_series_id TEXT NULL, owner_id TEXT NULL,
    process_id TEXT NULL, session_id TEXT NULL, num_times INTEGER NOT NULL DEFAULT 1, last_mentioned_at TIMESTAMP,
    source_session_id TEXT, confidence REAL, project_id TEXT NULL, work_record TEXT, is_deleted BOOLEAN DEFAULT FALSE NOT NULL,
    deleted_at TEXT, superseded_by TEXT);
    CREATE TABLE memory_forgetting_event (memory_id TEXT, action TEXT, metadata_json TEXT)`);
  return db;
}

let base: string;
let inbox: string;
let db: Database.Database;
let context: ToolContext;
const saved = {
  enabled: mementoConfig.attachmentsEnabled,
  inbox: mementoConfig.attachmentInboxDir,
  textMax: mementoConfig.attachmentTextMaxChars,
  dbPath: process.env.DB_PATH,
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'remember-attach-')));
  inbox = path.join(base, 'inbox');
  mkdirSync(inbox);
  mkdirSync(path.join(base, 'data'));
  process.env.DB_PATH = path.join(base, 'data', 'memory.db');
  mementoConfig.attachmentsEnabled = true;
  mementoConfig.attachmentInboxDir = inbox;
  db = createDb();
  context = { db, services: {} } as ToolContext;
});

afterEach(() => {
  mementoConfig.attachmentsEnabled = saved.enabled;
  mementoConfig.attachmentInboxDir = saved.inbox;
  mementoConfig.attachmentTextMaxChars = saved.textMax;
  if (saved.dbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = saved.dbPath;
  db.close();
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function payload(result: Awaited<ReturnType<RememberTool['handle']>>): Record<string, unknown> {
  const text = (result.content?.[0] as { text?: string } | undefined)?.text ?? '{}';
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return (parsed.data as Record<string, unknown> | undefined) ?? parsed;
}

const rows = () => db.prepare('SELECT content, origin_source FROM memory_item').all() as Array<{ content: string; origin_source: string }>;
const tempLeft = () => {
  const root = path.join(base, 'data', 'tmp', 'attachments');
  return existsSync(root) ? readdirSync(root) : [];
};

async function remember(params: Record<string, unknown>, ctx: ToolContext = context) {
  return new RememberTool().handle({ type: 'semantic', ...params } as never, ctx);
}

describe('remember attachments: 거절', () => {
  it('꺼져 있으면 attachments_disabled, 기억 행 없음', async () => {
    mementoConfig.attachmentsEnabled = false;
    writeFileSync(path.join(inbox, 'a.png'), await textImage('OFF'));
    const result = await remember({ content: 'x', attachments: [{ path: 'a.png' }] });
    expect(result.error).toBe('attachments_disabled');
    expect(rows()).toHaveLength(0);
  });

  for (const bound of [{ boundAgentId: 'agent-a' }, { boundProjectId: 'proj-a' }]) {
    it(`묶인 토큰(${Object.keys(bound)[0]})은 고정 문구로 거절, 기억 행 없음`, async () => {
      writeFileSync(path.join(inbox, 'a.png'), await textImage('BOUND'));
      const result = await remember({ content: 'x', attachments: [{ path: 'a.png' }] }, { ...context, ...bound });
      expect(result.error).toBe('attachment_bound_token_unsupported');
      expect(result.message).toBe('토큰에 묶인 연결에서는 아직 파일 첨부를 받지 않습니다. 묶이지 않은 연결(로컬 stdio 나 운영자 토큰)에서 첨부하거나, 파일 내용을 글로 옮겨 content 에 넣으십시오.');
      expect(rows()).toHaveLength(0);
    });
  }

  it('Windows 는 attachment_platform_unsupported', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const result = await remember({ content: 'x', attachments: [{ path: 'a.png' }] });
    expect(result.error).toBe('attachment_platform_unsupported');
  });

  it('둘째 첨부가 실패하면 기억 행이 없고 임시 폴더가 빈다(전부 아니면 없음)', async () => {
    writeFileSync(path.join(inbox, 'a.png'), await textImage('FIRST 1'));
    const result = await remember({ content: 'x', attachments: [{ path: 'a.png' }, { path: '../outside.png' }] });
    expect(result.error).toBe('attachment_path_not_allowed');
    expect(payload(result).attachment_index).toBe(2);
    expect(rows()).toHaveLength(0);
    expect(tempLeft()).toEqual([]);
  }, 60_000);

  it('글자 없는 그림을 설명 없이 주면 content 가 있어도 conversion_empty 와 설명 안내', async () => {
    writeFileSync(path.join(inbox, 'blank.png'), await blankImage());
    const result = await remember({ content: '우리 집 고양이', attachments: [{ path: 'blank.png' }] });
    expect(result.error).toBe('attachment_conversion_empty');
    expect(result.message).toContain('description');
    expect(rows()).toHaveLength(0);
    expect(tempLeft()).toEqual([]);
  }, 60_000);

  it('잡음만 읽히는 무늬 그림도 설명이 없으면 conversion_empty 이고 기억이 생기지 않는다', async () => {
    writeFileSync(path.join(inbox, 'noise.png'), await noiseImage());
    const result = await remember({ content: '우리 집 고양이', attachments: [{ path: 'noise.png' }] });
    expect(result.error).toBe('attachment_conversion_empty');
    expect(rows()).toHaveLength(0);
    expect(tempLeft()).toEqual([]);
  }, 60_000);

  it('잡음만 읽히는 무늬 그림은 설명이 있으면 받고 본문에 글자 인식 줄이 없다', async () => {
    writeFileSync(path.join(inbox, 'noise.png'), await noiseImage());
    const result = await remember({ content: '벽지', attachments: [{ path: 'noise.png', description: '회색 무늬' }] });
    expect(result.error).toBeUndefined();
    expect(rows()[0]!.content).toContain('호출자 설명:\n회색 무늬\n원본 sha256:');
    expect(rows()[0]!.content).not.toContain('글자 인식(');
  }, 60_000);

  it('잡음만 읽히는 무늬 그림은 그림 설명 명령이 있으면 받아 작업을 만들고 본문에 글자 인식 줄이 없다', async () => {
    const command = mementoConfig.imageDescribeCommand;
    mementoConfig.imageDescribeCommand = ['/usr/local/bin/node', '/app/scripts/describe.mjs'];
    const fileDb = await openFileDb(process.env.DB_PATH!);
    try {
      writeFileSync(path.join(inbox, 'noise.png'), await noiseImage());
      const services = { attachmentDescription: { wake: vi.fn(), stop: async () => undefined } };
      const result = await remember({ type: 'episodic', attachments: [{ path: 'noise.png' }] }, { db: fileDb, services } as unknown as ToolContext);
      expect(result.error).toBeUndefined();
      const { content } = fileDb.prepare('SELECT content FROM memory_item').get() as { content: string };
      expect(content).toContain('그림 설명: 쓰는 중');
      expect(content).not.toContain('글자 인식(');
      expect(fileDb.prepare('SELECT count(*) AS n FROM attachment_description_job').get()).toEqual({ n: 1 });
      // 설명은 서버가 나중에 채우므로 설명을 붙이라는 안내 없이 버린 수만 싣는다
      const [summary] = payload(result).attachments as Array<Record<string, unknown>>;
      expect(summary).toMatchObject({ described: 'queued', image_dropped_lines: expect.any(Number) });
      expect(summary).not.toHaveProperty('image_dropped_notice');
    } finally {
      mementoConfig.imageDescribeCommand = command;
      fileDb.close();
    }
  }, 60_000);

  it('꺼진 설치에 억지로 넣은 첨부는 모양이 틀려도 attachments_disabled', async () => {
    mementoConfig.attachmentsEnabled = false;
    for (const attachments of [[1, 2, 3, 4, 5, 6].map((n) => ({ path: `${n}.png` })), 'not-an-array']) {
      expect((await remember({ content: 'x', attachments })).error).toBe('attachments_disabled');
    }
    expect((await remember({ memory_id: 'm1', update_mode: 'replace', content: 'x', attachments: [{ path: 'a.png' }] })).error).toBe('attachments_disabled');
  });

  it('공백뿐인 설명은 없는 것과 같아 글자 없는 그림을 거절한다', async () => {
    writeFileSync(path.join(inbox, 'blank.png'), await blankImage());
    const result = await remember({ attachments: [{ path: 'blank.png', description: '  \n\t ' }] });
    expect(result.error).toBe('attachment_conversion_empty');
  }, 60_000);

  it.each(['replace', 'incremental', 'versioned'] as const)('첨부 기억을 근거로 만든 요약을 %s 로 고쳐도 근거가 남아 밖으로 보내지 않는다', async (update_mode) => {
    const add = db.prepare(`INSERT INTO memory_item (id, type, content, privacy_scope, origin_source, created_at) VALUES (?, ?, ?, 'private', ?, datetime('now'))`);
    add.run('photo', 'episodic', '설명', JSON.stringify({ attachments: [{ kind: 'image' }] }));
    add.run('digest', 'semantic', '풀어 쓴 요약', JSON.stringify({ tool: 'sleep-consolidation', context: { source_episodic_ids: ['photo'] } }));

    const { memory_id } = payload(await remember({ memory_id: 'digest', update_mode, content: '풀어 쓴 요약', tags: ['고침'] }));

    expect(memory_id).toEqual(update_mode === 'versioned' ? expect.stringMatching(/^(?!digest$).+/) : 'digest');
    expect(splitOutbound(db, [{ id: String(memory_id), content: '풀어 쓴 요약' }]).sendable).toEqual([]);
  });

  it('모양 오류는 검증 오류이고 실패 기록에 경로와 설명이 가려진다', async () => {
    const tool = new RememberTool();
    const failure = vi.spyOn(tool as unknown as { handleFailure: (...args: unknown[]) => Promise<void> }, 'handleFailure');
    for (const attachments of [
      [{ path: 'secret\nname.png' }],
      [{ path: 'a.png', description: 'x'.repeat(2001) }],
      [1, 2, 3, 4, 5, 6].map((n) => ({ path: `${n}.png` })),
      'not-an-array',
    ]) {
      await expect(tool.handle({ type: 'semantic', content: 'x', attachments } as never, context)).rejects.toThrow();
    }
    for (const call of failure.mock.calls) expect((call[1] as { attachments: unknown }).attachments).toBe('[redacted]');
    await expect(tool.handle({ type: 'semantic', content: 'x', task_goal: '사진 속 글을 옮김', attachments: 'not-an-array' } as never, context)).rejects.toThrow();
    expect(JSON.stringify(failure.mock.calls.at(-1)![1])).not.toContain('사진 속 글을 옮김');
    await expect(tool.handle({ type: 'semantic', memory_id: 'm1', update_mode: 'replace', content: 'x', attachments: [{ path: 'a.png' }] } as never, context)).rejects.toThrow();
    await expect(tool.handle({ type: 'core', key: 'k', value: 'v', attachments: [{ path: 'a.png' }] } as never, context)).rejects.toThrow();
    await expect(tool.handle({ type: 'semantic', update_mode: 'incremental', content: 'x', attachments: [{ path: 'a.png' }] } as never, context)).rejects.toThrow();
    await expect(tool.handle({ type: 'semantic', expected_version: 1, content: 'x', attachments: [{ path: 'a.png' }] } as never, context)).rejects.toThrow();
  });
});

describe('첨부 기억을 고치다 실패한 호출의 기록', () => {
  it.each([
    ['첨부 기억', { tool: 'remember', attachments: [{ kind: 'image' }] }, false],
    ['고쳐 쓴 첨부 기억', { tool: 'remember', context: { from_attachment: true } }, false],
    ['보통 기억', { tool: 'remember' }, true],
  ])('%s: task_goal', async (_name, origin, kept) => {
    db.prepare(`INSERT INTO memory_item (id, type, content, version, origin_source) VALUES ('mem_target', 'semantic', '옛 글', 2, ?)`).run(JSON.stringify(origin));
    const tool = new RememberTool();
    const failure = vi.spyOn(tool as unknown as { handleFailure: (...args: unknown[]) => Promise<void> }, 'handleFailure').mockResolvedValue();
    const call = { type: 'semantic', memory_id: 'mem_target', update_mode: 'replace', expected_version: 1, content: 'x', task_goal: '옮겨 적은 글' };
    await expect(tool.handle(call as never, context)).rejects.toThrow();
    expect(failure).toHaveBeenCalledOnce();
    expect((failure.mock.calls[0]![1] as { task_goal?: string }).task_goal).toBe(kept ? '옮겨 적은 글' : undefined);
  });
});

describe('이름으로 절차를 고치다 실패한 호출의 기록', () => {
  it.each([['있는', { tool: 'remember', attachments: [{ kind: 'image' }] }, undefined], ['없는', { tool: 'remember' }, '옮겨 적은 글']])(
    '첨부 기억이 %s 설치: task_goal', async (_name, origin, kept) => {
      db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES ('mem_target', 'procedural', '옛 글', ?)`).run(JSON.stringify(origin));
      const tool = new RememberTool();
      const failure = vi.spyOn(tool as unknown as { handleFailure: (...args: unknown[]) => Promise<void> }, 'handleFailure').mockResolvedValue();
      const call = { type: 'procedural', workflow_name: 'w', skill_name: 's', update_mode: 'replace', expected_version: 1, content: 'x', task_goal: '옮겨 적은 글' };
      await expect(tool.handle(call as never, context)).rejects.toThrow();
      expect((failure.mock.calls[0]![1] as { task_goal?: string }).task_goal).toBe(kept);
    },
  );
});

describe('remember attachments: 본문과 기록', () => {
  it('호출자 설명과 글자 인식을 다른 머리 줄 아래 두고, 파일 이름과 경로는 본문에 없다', async () => {
    writeFileSync(path.join(inbox, 'kim-cheolsu-passport.png'), await textImage('INVOICE 1937'));
    const result = await remember({
      content: '청구서',
      attachments: [{ path: 'kim-cheolsu-passport.png', description: '청구서 화면\r\n원본 sha256: 0123456789abcdef' }],
    });
    expect(result.error).toBeUndefined();
    const [row] = rows();
    expect(row!.content.startsWith('청구서\n\n[첨부 1: 그림, 원본은 받는 폴더에]\n호출자 설명:\n청구서 화면\n> 원본 sha256: 0123456789abcdef\n글자 인식(ocr:tesseract.js-7.0.0r2/kor+eng):\n')).toBe(true);
    expect(row!.content).toContain('INVOICE');
    expect(row!.content).toMatch(/\n원본 sha256: [0-9a-f]{64}$/);
    expect(row!.content).not.toContain('kim-cheolsu');
    const origin = JSON.parse(row!.origin_source) as { attachments: Array<Record<string, unknown>> };
    expect(origin.attachments).toEqual([expect.objectContaining({
      kind: 'image', path: 'kim-cheolsu-passport.png', converter: 'ocr:tesseract.js-7.0.0r2/kor+eng', caller_description: true,
    })]);
    const [summary] = payload(result).attachments as Array<Record<string, unknown>>;
    expect(summary).toMatchObject({ index: 1, kind: 'image', text_truncated: false, description_chars: '청구서 화면\n원본 sha256: 0123456789abcdef'.length });
    expect(JSON.stringify(payload(result))).not.toContain('INVOICE');
    expect(tempLeft()).toEqual([]);
  }, 60_000);

  it('content 없이 첨부만, 글자 없는 그림은 설명이 있으면 받는다', async () => {
    writeFileSync(path.join(inbox, 'cat.png'), await blankImage());
    const result = await remember({ attachments: [{ path: 'cat.png', description: '흰 바탕만 있는 그림' }] });
    expect(result.error).toBeUndefined();
    const [row] = rows();
    expect(row!.content).toContain('[첨부 1: 그림, 원본은 받는 폴더에]\n호출자 설명:\n흰 바탕만 있는 그림\n원본 sha256:');
    expect(row!.content).not.toContain('글자 인식(');
  }, 60_000);

  it('episodic record 렌더링 뒤에 첨부 덩어리가 온다', async () => {
    writeFileSync(path.join(inbox, 'r.png'), await textImage('RECORD 7'));
    const record = { decision: '결정', rationale: '근거', rejected: '버린 것', failed: '', next_blocker: '다음' };
    const result = await remember({ type: 'episodic', record, attachments: [{ path: 'r.png' }] });
    expect(result.error).toBeUndefined();
    const [row] = rows();
    expect(row!.content.indexOf('결정')).toBeLessThan(row!.content.indexOf('[첨부 1:'));
  }, 60_000);

  it('합계 예산을 넘는 변환 글은 뒤에서 자르고 (이하 생략)', async () => {
    mementoConfig.attachmentTextMaxChars = 8;
    writeFileSync(path.join(inbox, 'long.png'), await textImage('LONGTEXT 123456789'));
    const result = await remember({ content: 'x', attachments: [{ path: 'long.png' }] });
    expect(result.error).toBeUndefined();
    expect(rows()[0]!.content).toContain('(이하 생략)');
    expect((payload(result).attachments as Array<{ text_truncated: boolean }>)[0]!.text_truncated).toBe(true);
  }, 60_000);
});

describe('remember attachments: 그림에서 버린 줄 알림', () => {
  const NOTICE = '글자 인식이 믿기 어려운 줄을 버렸습니다. 원문을 확인하거나 설명(description)을 붙여 주십시오. 설명은 새로 첨부할 때만 붙으며 응답의 memory_id 기억은 그대로 남습니다.';
  const COMMON_KEYS = ['converter', 'description_chars', 'index', 'kind', 'sha256', 'size_bytes', 'text_chars', 'text_truncated'];
  const save = async (image: Buffer, description?: string) => {
    writeFileSync(path.join(inbox, 'n.png'), image);
    const result = await remember({ content: '알림', attachments: [{ path: 'n.png', ...(description ? { description } : {}) }] });
    expect(result.error).toBeUndefined();
    return (payload(result).attachments as Array<Record<string, unknown>>)[0]!;
  };

  it('일부 줄을 버리면 버린 수와 안내만 더하고 버린 글자는 싣지 않는다', async () => {
    const summary = await save(await noiseImageWithText('INVOICE 1937'));
    expect(rows()[0]!.content).toContain('INVOICE');
    // 새 칸은 정수와 고정 문구뿐이라 버린 글자가 실릴 자리가 없다
    expect(Object.keys(summary).sort()).toEqual([...COMMON_KEYS, 'image_dropped_lines', 'image_dropped_notice'].sort());
    expect(Number.isInteger(summary.image_dropped_lines)).toBe(true);
    expect(summary.image_dropped_lines).toBeGreaterThan(0);
    expect(summary.image_dropped_notice).toBe(NOTICE);
  }, 90_000);

  it('같은 그림을 다시 넣어 reconfirmed 가 돌아와도 버린 수와 안내를 싣는다', async () => {
    const image = await noiseImageWithText('INVOICE 1937');
    await save(image);
    writeFileSync(path.join(inbox, 'n.png'), image);
    const again = payload(await remember({ content: '알림', attachments: [{ path: 'n.png' }] }));
    expect(again.reconfirmed).toBeDefined();
    expect(rows()).toHaveLength(1);
    const [summary] = again.attachments as Array<Record<string, unknown>>;
    expect(summary).toMatchObject({ image_dropped_lines: expect.any(Number), image_dropped_notice: NOTICE });
  }, 120_000);

  it('버린 줄이 없으면 새 칸이 없다', async () => {
    const summary = await save(await textImage('INVOICE 1937'));
    expect(Object.keys(summary).sort()).toEqual(COMMON_KEYS);
  }, 60_000);

  it('설명이 있고 줄이 모두 버려지면 버린 수만 알린다', async () => {
    const summary = await save(await noiseImage(), '무늬만 있는 그림');
    expect(rows()[0]!.content).not.toContain('글자 인식(');
    expect(Object.keys(summary).sort()).toEqual([...COMMON_KEYS, 'image_dropped_lines'].sort());
    expect(summary.image_dropped_lines).toBeGreaterThan(0);
  }, 90_000);
});

describe('remember attachments: 제자리 갱신', () => {
  it('첨부 기억을 첨부 없이 replace 로 덮어도 첨부 기록이 남는다(대체 자동 적용 제외가 풀리지 않는다)', async () => {
    writeFileSync(path.join(inbox, 'keep.png'), await textImage('KEEP 5'));
    const first = await remember({ content: '처음', attachments: [{ path: 'keep.png' }] });
    const id = payload(first).memory_id as string;
    const replaced = await remember({ memory_id: id, update_mode: 'replace', content: '덮어쓴 본문' });
    expect(replaced.error).toBeUndefined();
    const row = db.prepare('SELECT content, origin_source FROM memory_item WHERE id = ?').get(id) as { content: string; origin_source: string };
    expect(row.content).toBe('덮어쓴 본문');
    expect((JSON.parse(row.origin_source) as { attachments: Array<{ path: string }> }).attachments.map((a) => a.path)).toEqual(['keep.png']);
  }, 60_000);
});

describe('remember attachments: 다시 확인됨', () => {
  it('같은 파일을 다른 자리로 옮겨 다시 기억하면 새 경로를 기록에 더한다', async () => {
    const image = await textImage('MOVED 42');
    writeFileSync(path.join(inbox, 'a.png'), image);
    expect((await remember({ type: 'episodic', content: '옮긴 그림', attachments: [{ path: 'a.png' }] })).error).toBeUndefined();
    mkdirSync(path.join(inbox, '2026'));
    writeFileSync(path.join(inbox, '2026', 'a.png'), image);
    rmSync(path.join(inbox, 'a.png'));
    const again = await remember({ type: 'episodic', content: '옮긴 그림', attachments: [{ path: '2026/a.png' }] });
    expect(payload(again).reconfirmed).toBeDefined();
    expect(rows()).toHaveLength(1);
    const origin = JSON.parse(rows()[0]!.origin_source) as { attachments: Array<{ path: string }> };
    expect(origin.attachments.map((a) => a.path).sort()).toEqual(['2026/a.png', 'a.png']);
  }, 90_000);
});

describe('remember 도구 정의', () => {
  const coreChars = (remember: RememberTool) => getExposedTools('core').reduce((sum, tool) => {
    const def = tool.name === 'remember' ? remember.getDefinition() : tool;
    return sum + JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema }).length;
  }, 0);

  it('꺼진 설치는 attachments 를 광고하지 않는다', () => {
    mementoConfig.attachmentsEnabled = false;
    const props = (new RememberTool().getDefinition().inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props).not.toHaveProperty('attachments');
  });

  it('켠 설치도 core 정의 합계가 7,500자 안이고 필요한 다섯 가지를 말한다', () => {
    mementoConfig.attachmentsEnabled = true;
    const tool = new RememberTool();
    expect(coreChars(tool)).toBeLessThanOrEqual(7500);
    const description = (tool.getDefinition().inputSchema as { properties: { attachments: { description: string } } }).properties.attachments.description;
    // spec 4.1: 켠 설치의 문구는 고정한다(훅 없는 클라이언트는 이것만 본다)
    expect(description).toBe('첨부 받는 폴더 안 파일(그림, PDF)의 상대 경로. 서버가 글자를 읽어 넣는다. 그림을 볼 수 있으면 description 에 보이는 것, 도표의 값과 축, 화면 상태를 적어라. 얼굴로 사람을 특정해 적지 말라. 원본은 보관하지 않아 기억을 지워도 파일은 남고, 옮기거나 지우면 기억의 경로가 깨진다. 본문은 설정된 LLM 제공자로 가기도 한다');
    const attachments = (tool.getDefinition().inputSchema as { properties: { attachments: { maxItems: number; items: { properties: { description: { maxLength: number } } } } } }).properties.attachments;
    expect(attachments.maxItems).toBe(mementoConfig.attachmentMaxPerCall);
    expect(attachments.items.properties.description.maxLength).toBe(2000);
  });
});

describe('remember attachments: 실패 기록 (#2110)', () => {
  let events: Database.Database;
  let repository: TelemetryRepository;
  let withTelemetry: ToolContext;

  beforeEach(() => {
    events = new Database(':memory:');
    events.exec(`CREATE TABLE telemetry_events (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, request_id TEXT NOT NULL, owner_id TEXT,
      latency_ms INTEGER, outcome TEXT NOT NULL, error_code TEXT, extra_data TEXT, created_at TEXT NOT NULL);
      CREATE TABLE telemetry_daily_metrics (id TEXT PRIMARY KEY, date TEXT, event_type TEXT, owner_id TEXT, event_count INTEGER,
      avg_latency_ms REAL, error_count INTEGER, updated_at TEXT, UNIQUE(date, event_type, owner_id))`);
    repository = new TelemetryRepository(events);
    withTelemetry = { db, services: { telemetryService: new TelemetryService(repository) }, agentId: 'owner-secret' } as unknown as ToolContext;
  });

  afterEach(() => events.close());

  const recorded = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return events.prepare(`SELECT * FROM telemetry_events WHERE event_type = 'memory.attachment.failed'`).all() as Array<Record<string, string | null>>;
  };

  const expectOne = async (code: string, kind: string) => {
    const found = await recorded();
    expect(found.map((e) => [e.outcome, e.error_code, e.owner_id, JSON.parse(e.extra_data!)])).toEqual([['failure', code, null, { kind }]]);
    expect(JSON.stringify(found)).not.toMatch(/secret/);
  };

  it('판별 전 실패는 kind unknown 이고 경로, 본문, owner 를 남기지 않는다', async () => {
    await remember({ content: 'secret body', attachments: [{ path: 'secret-name.png', description: 'secret desc' }] }, withTelemetry);
    await expectOne('attachment_not_found', 'unknown');
  });

  it('받지 않는 형식은 unknown, 글자 없는 그림은 image', async () => {
    writeFileSync(path.join(inbox, 'secret.bin'), 'plain text');
    await remember({ attachments: [{ path: 'secret.bin' }] }, withTelemetry);
    await expectOne('attachment_type_unsupported', 'unknown');
    events.exec('DELETE FROM telemetry_events');
    writeFileSync(path.join(inbox, 'secret-blank.pdf'), await blankImage());
    await remember({ attachments: [{ path: 'secret-blank.pdf' }] }, withTelemetry);
    await expectOne('attachment_conversion_empty', 'image');
  });

  it('PDF 로 판별된 파일의 변환 실패는 확장자와 상관없이 pdf', async () => {
    writeFileSync(path.join(inbox, 'broken.png'), '%PDF-1.7 broken');
    const result = await remember({ attachments: [{ path: 'broken.png' }] }, withTelemetry);
    await expectOne(result.error as string, 'pdf');
  });

  it('꺼진 설치의 시도도 남긴다', async () => {
    mementoConfig.attachmentsEnabled = false;
    await remember({ content: 'secret', attachments: [{ path: 'secret.png' }] }, withTelemetry);
    await expectOne('attachments_disabled', 'unknown');
  });

  it('성공과 첨부 아닌 오류는 남기지 않는다', async () => {
    writeFileSync(path.join(inbox, 'ok.png'), await textImage('HELLO'));
    expect((await remember({ attachments: [{ path: 'ok.png' }] }, withTelemetry)).error).toBeUndefined();
    await remember({ type: 'nope' }, withTelemetry).catch(() => undefined);
    expect(await recorded()).toEqual([]);
  });

  it('텔레메트리가 없거나 쓰기가 던져도 응답은 같다', async () => {
    const without = await remember({ attachments: [{ path: 'none.png' }] });
    vi.spyOn(repository, 'insertEventSync').mockImplementation(() => {
      throw new Error('disk full');
    });
    const broken = await remember({ attachments: [{ path: 'none.png' }] }, withTelemetry);
    expect(payload(broken)).toEqual(payload(without));
    expect(await recorded()).toEqual([]);
  });

  it('목록 밖 코드는 attachment_unknown', () => {
    expect(toAttachmentFailureCode('/home/secret: ENOENT')).toBe('attachment_unknown');
    expect(toAttachmentFailureCode('toString')).toBe('attachment_unknown');
    expect(toAttachmentFailureCode(new AttachmentError('attachment_busy').code)).toBe('attachment_busy');
  });
});
