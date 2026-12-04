import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../../shared/config/index.js';
import { describeRecallTool, context, db, hybridSearchEngine, tool } from './recall-tool.test-setup.js';

const SHA = 'a'.repeat(64);
const PNG = Buffer.from('0123456789'); // 10 bytes

type Entry = { kind?: string; sha256?: string; size_bytes?: number; path: string };

const origin = (...entries: Entry[]) =>
  JSON.stringify({
    attachments: entries.map((e) => ({ kind: 'image', sha256: SHA, size_bytes: 10, converter: 'ocr:t', caller_description: false, ...e })),
  });

describeRecallTool('첨부 경로 (#1937 9절)', () => {
  let tmp: string;
  let inbox: string;
  let saved: Pick<typeof mementoConfig, 'attachmentsEnabled' | 'attachmentInboxDir' | 'attachmentInboxHostDir'>;

  beforeEach(() => {
    saved = {
      attachmentsEnabled: mementoConfig.attachmentsEnabled,
      attachmentInboxDir: mementoConfig.attachmentInboxDir,
      attachmentInboxHostDir: mementoConfig.attachmentInboxHostDir,
    };
    tmp = mkdtempSync(path.join(os.tmpdir(), 'recall-att-'));
    inbox = path.join(tmp, 'inbox');
    mkdirSync(inbox);
    mementoConfig.attachmentsEnabled = true;
    mementoConfig.attachmentInboxDir = inbox;
    mementoConfig.attachmentInboxHostDir = undefined;
  });

  afterEach(() => {
    Object.assign(mementoConfig, saved);
    rmSync(tmp, { recursive: true, force: true });
  });

  function seed(id: string, originSource: string | null, ownerId: string | null = null): void {
    db.prepare(
      `INSERT INTO memory_item (id, type, content, importance, created_at, origin_source, owner_id)
       VALUES (?, 'semantic', '그림 기억', 0.8, CURRENT_TIMESTAMP, ?, ?)`,
    ).run(id, originSource, ownerId);
  }

  async function recallOne(id: string, ctx: Record<string, unknown> = {}, params: Record<string, unknown> = {}) {
    vi.spyOn(hybridSearchEngine, 'search').mockResolvedValue({
      items: [{ id, content: '그림 기억', type: 'semantic', importance: 0.8, created_at: new Date().toISOString(), finalScore: 0.9 }],
      total_count: 1,
      query_time: 1,
    } as never);
    const result = await tool.handle({ query: '그림', type: 'semantic', include_metadata: true, limit: 3, ...params }, { ...context, ...ctx });
    return JSON.parse(result.content[0].text).items[0] as Record<string, unknown>;
  }

  it('파일이 있으면 present, 없으면 missing, 크기가 다르면 changed', async () => {
    writeFileSync(path.join(inbox, 'ok.png'), PNG);
    writeFileSync(path.join(inbox, 'big.png'), Buffer.concat([PNG, PNG]));
    seed('m1', origin({ path: 'ok.png' }, { path: 'gone.png' }, { path: 'big.png' }));

    const item = await recallOne('m1');

    expect(item.attachments).toEqual([
      { index: 1, kind: 'image', path: 'ok.png', host_path: path.join(inbox, 'ok.png'), sha256: SHA, state: 'present' },
      { index: 2, kind: 'image', path: 'gone.png', host_path: path.join(inbox, 'gone.png'), sha256: SHA, state: 'missing' },
      { index: 3, kind: 'image', path: 'big.png', host_path: path.join(inbox, 'big.png'), sha256: SHA, state: 'changed' },
    ]);
  });

  it('기능이 꺼지면 state 를 빼고 host_path 는 저장된 경로로 만든다', async () => {
    mementoConfig.attachmentsEnabled = false;
    seed('m1', origin({ path: 'sub/a.png' }));

    const item = await recallOne('m1');

    expect(item.attachments).toEqual([
      { index: 1, kind: 'image', path: 'sub/a.png', host_path: path.join(inbox, 'sub', 'a.png'), sha256: SHA },
    ]);
  });

  it('호스트 쪽 받는 폴더 설정이 있으면 host_path 가 그것을 쓰고 path 는 그대로다', async () => {
    mementoConfig.attachmentInboxHostDir = '/home/me/inbox';
    seed('m1', origin({ path: 'a/b.png' }));

    const item = await recallOne('m1');

    expect(item.attachments).toEqual([
      expect.objectContaining({ path: 'a/b.png', host_path: '/home/me/inbox/a/b.png', state: 'missing' }),
    ]);
  });

  it('recall 이 내보내는 origin_source 에는 첨부 경로와 크기가 없고 나머지 칸은 남는다', async () => {
    seed('m1', origin({ path: 'secret-name.png' }));

    const item = await recallOne('m1');

    expect(JSON.stringify(item.origin_source)).not.toContain('secret-name');
    expect(item.origin_source).toEqual({
      attachments: [{ kind: 'image', sha256: SHA, converter: 'ocr:t', caller_description: false }],
    });
  });

  it('호출자가 소유자가 아니거나 본문 읽기 권한이 없으면 attachments 칸이 없고 origin_source 에도 경로가 없다', async () => {
    seed('m1', origin({ path: 'secret-name.png' }), 'agent-other');

    const bound = await recallOne('m1', { boundAgentId: 'agent-me' });
    expect(bound).not.toHaveProperty('attachments');
    expect(JSON.stringify(bound)).not.toContain('secret-name');

    const noRead = await recallOne('m1', { canReadMemories: false });
    expect(noRead).not.toHaveProperty('attachments');
    expect(JSON.stringify(noRead)).not.toContain('secret-name');
  });

  it('백슬래시가 든 파일 이름은 받는 쪽과 같이 내보낸다(조용히 빠지지 않는다)', async () => {
    seed('m1', origin({ path: 'back\\slash.png' }));
    const item = await recallOne('m1');
    expect((item.attachments as Array<{ path: string }>).map((a) => a.path)).toEqual(['back\\slash.png']);
  });

  it('백슬래시로 쓴 .. 경로는 내보내지 않는다(백슬래시를 구분자로 읽는 호스트)', async () => {
    seed('m1', origin({ path: 'x\\..\\..\\secret.png' }, { path: 'ok\\name.png' }));
    const item = await recallOne('m1');
    expect((item.attachments as Array<{ path: string }>).map((a) => a.path)).toEqual(['ok\\name.png']);
  });

  it('프로젝트에만 묶인 토큰에게는 운영자 첨부 경로를 싣지 않는다', async () => {
    seed('m1', origin({ path: 'ok.png' }));
    const item = await recallOne('m1', { boundProjectId: 'proj-a' });
    expect(item).not.toHaveProperty('attachments');
  });

  it('index 는 기록 안의 자리이고, 받는 폴더 밖을 가리키게 고친 저장 경로는 내보내지 않는다', async () => {
    seed('m1', JSON.stringify({ tool: 'remember', attachments: [
      { kind: 'image', path: '../../.ssh/id_rsa', sha256: SHA, size_bytes: 1 },
      { kind: 'image', path: '/etc/passwd', sha256: SHA, size_bytes: 1 },
      { kind: 'pdf', path: 'doc.pdf', sha256: SHA, size_bytes: 1 },
    ] }));
    const item = await recallOne('m1');
    expect((item.attachments as Array<{ index: number; path: string }>).map((a) => [a.index, a.path])).toEqual([[3, 'doc.pdf']]);
  });

  it('토큰이 묶여 있어도 자기 기억이면 싣는다', async () => {
    seed('m1', origin({ path: 'a.png' }), 'agent-me');

    const item = await recallOne('m1', { boundAgentId: 'agent-me' });

    expect(item.attachments).toHaveLength(1);
  });

  it('include_metadata 가 꺼져도 attachments 칸은 실리고 origin_source 는 없다', async () => {
    seed('m1', origin({ path: 'a.png' }));

    const item = await recallOne('m1', {}, { include_metadata: false });

    expect(item.attachments).toHaveLength(1);
    expect(item).not.toHaveProperty('origin_source');
  });

  it('줄바꿈, 제어 문자, U+2028, 방향 제어 문자가 든 이름은 U+FFFD 로 바꿔 내보낸다', async () => {
    const dirty = 'a\nb\u2028c\u202Ed\u2066e\u0007.png';
    seed('m1', origin({ path: dirty }));

    const item = await recallOne('m1');

    const [view] = item.attachments as Array<{ path: string; host_path: string }>;
    expect(view?.path).toBe('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFD.png');
    expect(view?.host_path.endsWith('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFD.png')).toBe(true);
    expect(JSON.stringify(item.attachments)).not.toMatch(/\\n|\\u2028|\\u202e/i);
  });

  it('보이지 않는 글자(태그 문자, LRM, 제로폭 공백, BOM)도 U+FFFD 로 바꾼다', async () => {
    seed('m1', origin({ path: 'x\u{E0041}y\u200Ez\u200Bw\uFEFF.png' }));
    const item = await recallOne('m1');
    expect((item.attachments as Array<{ path: string }>)[0]?.path).toBe('x\uFFFDy\uFFFDz\uFFFDw\uFFFD.png');
  });

  it('받는 폴더 밖을 가리키는 링크로 바뀐 경로는 missing 이다', async () => {
    const outside = path.join(tmp, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'x.png'), PNG);
    symlinkSync(path.join(outside, 'x.png'), path.join(inbox, 'file-link.png'));
    symlinkSync(outside, path.join(inbox, 'dir-link'));
    seed('m1', origin({ path: 'file-link.png' }, { path: 'dir-link/x.png' }));

    const item = await recallOne('m1');

    expect((item.attachments as Array<{ state: string }>).map((a) => a.state)).toEqual(['missing', 'missing']);
  });

  it('JSON 이 아닌 origin_source 나 attachments 가 없는 행은 던지지 않고 칸이 없다', async () => {
    seed('plain', '옛 행의 그냥 글자');
    seed('none', JSON.stringify({ kind: 'chat' }));
    seed('broken', JSON.stringify({ attachments: [{ path: 3 }, 'x', null] }));

    for (const id of ['plain', 'none', 'broken']) {
      const item = await recallOne(id);
      expect(item).not.toHaveProperty('attachments');
    }
  });
});
