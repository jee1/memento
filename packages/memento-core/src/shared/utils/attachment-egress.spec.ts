import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hardDeleteMemoryItem } from '../../domains/forgetting/index.js';
import { setupTestDatabase } from '../../test/helpers/test-database.js';
import { holdsAttachmentLines, inheritAttachmentSources, marksAttachments, splitOutbound } from './attachment-egress.js';
import { SERVER_LINE_HEADS } from './server-line-heads.js';

describe('첨부 글 알아보기 (#1937)', () => {
  it('첨부 표시를 읽는다', () => {
    expect(marksAttachments(null)).toBe(false);
    expect(marksAttachments('{"tool":"remember"}')).toBe(false);
    expect(marksAttachments('{"attachments":null}')).toBe(false);
    expect(marksAttachments('{"attachments":[{"kind":"image"}]}')).toBe(true);
    expect(marksAttachments('{"note":"\\"attachments\\" 라는 낱말"}')).toBe(false);
  });

  it('읽을 수 없는 표시에 그 낱말이 보이면 첨부로 본다', () => {
    expect(marksAttachments('{"attachments":[{"kind":')).toBe(true);
    expect(marksAttachments('깨진 글')).toBe(false);
  });

  it('서버가 만드는 첨부 덩어리 줄은 앞뒤에 다른 글이 붙어도 잡는다', () => {
    const lines = [
      SERVER_LINE_HEADS.attachmentBlock.render(12, '그림'),
      SERVER_LINE_HEADS.descriptionText.render('fake#1'),
      SERVER_LINE_HEADS.sha256.render('a'.repeat(64)),
    ];
    for (const line of lines) expect(holdsAttachmentLines(`앞 글 ${line} 뒤 글`)).toBe(true);
    // 표시 목록의 SQL 이 같은 줄을 instr 로 찾는다 (memory-item-repository SUPERSEDE_SCOPE_SQL)
    expect(lines[0]).toContain('원본은 받는 폴더에]');
  });

  it('첨부를 말하기만 하는 보통 글은 막지 않는다', () => {
    expect(holdsAttachmentLines('PR 에 [첨부 2건] 을 올렸다. 그림 설명도 붙였다. sha256 을 적었다')).toBe(false);
  });
});

describe('요약의 근거 기억 (#1937)', () => {
  it('근거에 첨부 기억이 있으면 머리 줄 없이 풀어 쓴 요약도 보내지 않는다', async () => {
    const db = await setupTestDatabase();
    try {
      const insert = db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES (?, 'episodic', ?, ?)`);
      insert.run('photo', '설명', '{"attachments":[{"kind":"image"}]}');
      insert.run('moved', `[첨부 1: 그림, 원본은 받는 폴더에]`, '{}');
      insert.run('plain', '보통', '{}');
      const digest = (id: string, sources: string[]) => {
        insert.run(id, '풀어 쓴 요약', JSON.stringify({ tool: 'sleep-consolidation', context: { source_episodic_ids: sources } }));
        return { id, content: '풀어 쓴 요약' };
      };
      const split = splitOutbound(db, [
        digest('from-photo', ['plain', 'photo']), digest('from-moved', ['moved']), digest('from-plain', ['plain']), digest('source-gone', ['gone']),
      ]);

      expect(split.withheld.map((m) => m.id)).toEqual(['from-photo', 'from-moved']);
      expect(split.sendable.map((m) => m.id)).toEqual(['from-plain', 'source-gone']);
    } finally {
      db.close();
    }
  });
});

describe('첨부에서 온 근거 잇기 (#1937)', () => {
  let db: Database.Database;
  const add = (id: string, origin: unknown, content = '풀어 쓴 요약') =>
    db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES (?, 'semantic', ?, ?)`).run(id, content, JSON.stringify(origin));
  const digestOf = (...sources: string[]) => ({ tool: 'sleep-consolidation', context: { source_episodic_ids: sources } });
  const sendable = (...ids: string[]) => splitOutbound(db, ids.map((id) => ({ id, content: '풀어 쓴 요약' }))).sendable.map((m) => m.id);

  beforeEach(async () => {
    db = await setupTestDatabase();
    db.pragma('foreign_keys = ON');
  });
  afterEach(() => db.close());

  it('고친 요약의 새 origin 에 옛 근거를 더하고 새 칸은 그대로 둔다', () => {
    add('digest', digestOf('a', 'b'));
    const next = JSON.stringify({ tool: 'remember', context: { type: 'semantic', source_episodic_ids: ['b', 'c'] } });
    expect(JSON.parse(inheritAttachmentSources(db, 'digest', next))).toEqual({
      tool: 'remember', context: { type: 'semantic', source_episodic_ids: ['a', 'b', 'c'] },
    });
  });

  it('근거가 없던 기억의 origin 은 글자 그대로 둔다', () => {
    add('plain', { tool: 'remember' });
    expect(inheritAttachmentSources(db, 'plain', '{ "tool": "x" }')).toBe('{ "tool": "x" }');
    expect(inheritAttachmentSources(db, 'gone', '{ "tool": "x" }')).toBe('{ "tool": "x" }');
  });

  it('세션 요약은 고쳐서 도구 이름이 바뀌어도 첨부에서 왔다는 표시가 남는다', () => {
    add('session', { tool: 'agent-session-summary' }, '{"attachments": [{"path": "a.jpg"}]}');
    const once = inheritAttachmentSources(db, 'session', '{"tool":"remember"}');
    add('edited', JSON.parse(once));
    add('again', JSON.parse(inheritAttachmentSources(db, 'edited', '{"tool":"remember"}')));
    expect(sendable('edited', 'again')).toEqual([]);
  });

  it('근거인 첨부 기억이 영구 삭제된 뒤에도 요약을 보내지 않는다. 보통 기억이 지워진 요약은 그대로 보낸다', () => {
    add('photo', { attachments: [{ kind: 'image' }] });
    add('plain', { tool: 'remember' });
    add('from-photo', digestOf('photo', 'plain'));
    add('from-plain', digestOf('plain'));
    for (const id of ['photo', 'plain']) {
      expect(hardDeleteMemoryItem(db, id, { reason: '시험', policy: 'manual' } as never, { force: true })).toBe(true);
    }

    expect(sendable('from-photo', 'from-plain')).toEqual(['from-plain']);
  });

  it('새 origin 에 첨부 칸이 그대로 있어도 고쳐 쓴 기억이라고 표시한다', () => {
    add('photo', { attachments: [{ kind: 'image' }] });
    const kept = '{"tool":"remember","attachments":[{"kind":"image"}]}';
    expect(JSON.parse(inheritAttachmentSources(db, 'photo', kept))).toEqual({ ...JSON.parse(kept), context: { from_attachment: true } });
    expect(JSON.parse(inheritAttachmentSources(db, 'photo', '{"tool":"remember"}'))).toEqual({ tool: 'remember', context: { from_attachment: true } });
  });
});

describe('에이전트 세션 요약 (#1937)', () => {
  it('도구 입력이나 결과에 첨부 칸이 든 세션 요약은 보내지 않는다', async () => {
    const db = await setupTestDatabase();
    try {
      const add = (id: string, tool: string, content: string) => {
        db.prepare(`INSERT INTO memory_item (id, type, content, origin_source) VALUES (?, 'episodic', ?, ?)`).run(id, content, JSON.stringify({ tool }));
        return { id, content };
      };
      const input = JSON.stringify({ input: { attachments: [{ path: 'a.jpg', description: '사진 속 내용' }] } }, null, 2);
      const split = splitOutbound(db, [
        add('input', 'agent-session-summary', input),
        add('nested', 'agent-session-summary', JSON.stringify({ output: JSON.stringify({ text: input }) })),
        add('clean', 'agent-session-summary', '{"input":{"content":"보통"}}'),
        add('spoken', 'remember', input),
        add('empty', 'agent-session-summary', '{"attachments": [ ], "next": {"attachments":null}}'),
      ]);

      expect(split.withheld.map((m) => m.id)).toEqual(['input', 'nested']);
      expect(split.sendable.map((m) => m.id)).toEqual(['clean', 'spoken', 'empty']);
    } finally {
      db.close();
    }
  });
});
