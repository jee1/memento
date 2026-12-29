import { describe, expect, it } from 'vitest';
import { attachmentNoteLines, fenceServerNotes, type AttachmentLocation } from './attachment-notes.js';

const loc = (overrides: Partial<AttachmentLocation> = {}): AttachmentLocation => ({
  index: 1,
  kind: 'image',
  path: 'inbox/a.jpg',
  host_path: '/home/me/a.jpg',
  sha256: 'b'.repeat(64),
  ...overrides,
});

describe('attachmentNoteLines (#1937)', () => {
  it('state 값마다 정확한 줄을 낸다', () => {
    expect(attachmentNoteLines(1, [loc({ state: 'present' })])).toEqual(['1번 기억 첨부 1 (있음): "/home/me/a.jpg"']);
    expect(attachmentNoteLines(2, [loc({ index: 2, state: 'missing' })])).toEqual(['2번 기억 첨부 2 (없음): "/home/me/a.jpg"']);
    expect(attachmentNoteLines(3, [loc({ index: 3, state: 'changed' })])).toEqual(['3번 기억 첨부 3 (바뀜): "/home/me/a.jpg"']);
  });

  it('state 가 없으면 괄호와 앞 공백을 뺀다', () => {
    expect(attachmentNoteLines(1, [loc()])).toEqual(['1번 기억 첨부 1: "/home/me/a.jpg"']);
  });

  it('원본이 그대로 있지 않고 복사본이 있으면 복사본의 자리를 적는다', () => {
    const download = '/admin/attachments/11111111-1111-4111-8111-111111111111';
    const copy = { state: 'stored', download } as const;
    for (const state of ['missing', 'changed'] as const) {
      expect(attachmentNoteLines(1, [loc({ state, copy })])).toEqual([`1번 기억 첨부 1 (복사본 있음): "${download}"`]);
    }
    expect(attachmentNoteLines(1, [loc({ state: 'missing', copy: { state: 'stored', path: '/data/a.png' } })])).toEqual(['1번 기억 첨부 1 (복사본 있음): "/data/a.png"']);
    expect(attachmentNoteLines(1, [loc({ state: 'present', copy })])).toEqual(['1번 기억 첨부 1 (있음): "/home/me/a.jpg"']);
    expect(attachmentNoteLines(1, [loc({ state: 'missing', copy: { state: 'missing' } })])).toEqual(['1번 기억 첨부 1 (없음): "/home/me/a.jpg"']);
  });

  it('원본의 상태를 모르면 복사본이 있어도 원본의 자리를 적는다', () => {
    for (const copy of [{ state: 'stored', download: '/admin/attachments/x' }, { state: 'stored', path: '/data/a.png' }] as const) {
      expect(attachmentNoteLines(1, [loc({ copy })])).toEqual(['1번 기억 첨부 1: "/home/me/a.jpg"']);
    }
  });

  it('복사본 칸의 모양이 틀리면 원본의 자리를 적는다 (서버 JSON)', () => {
    for (const copy of [null, 'stored', { state: 'stored' }, { state: 'stored', download: 1 }, { state: 'stored', path: '' }]) {
      expect(attachmentNoteLines(1, [loc({ state: 'missing', copy: copy as never })])).toEqual(['1번 기억 첨부 1 (없음): "/home/me/a.jpg"']);
    }
  });

  it('모양이 틀린 항목은 조용히 건너뛴다 (서버 JSON)', () => {
    const bad = [
      null,
      '문자열',
      loc({ index: 1.5 }),
      loc({ index: Number.NaN }),
      loc({ host_path: '' }),
      loc({ host_path: 42 as unknown as string }),
    ];
    expect(attachmentNoteLines(1, bad as unknown as AttachmentLocation[])).toEqual([]);
    expect(attachmentNoteLines(1, [bad[2], loc({ index: 2 }), bad[3]] as unknown as AttachmentLocation[]))
      .toEqual(['1번 기억 첨부 2: "/home/me/a.jpg"']);
  });

  it('배열이 아니거나 undefined 면 빈 목록이다', () => {
    expect(attachmentNoteLines(1, undefined)).toEqual([]);
    expect(attachmentNoteLines(1, {} as unknown as AttachmentLocation[])).toEqual([]);
  });

  it('경로에 따옴표와 줄바꿈 글자가 들어도 한 줄로 남는다', () => {
    const [line] = attachmentNoteLines(1, [loc({ host_path: '/home/me/a"b\nc.jpg' })]);
    // JSON.stringify 가 따옴표와 줄바꿈을 이스케이프하므로 줄이 쪼개지지 않는다
    expect(line).toBe('1번 기억 첨부 1: "/home/me/a\\"b\\nc.jpg"');
    expect(line.split('\n')).toHaveLength(1);
  });
});

describe('fenceServerNotes (#1937 9.2)', () => {
  it('줄이 없으면 빈 글이다', () => {
    expect(fenceServerNotes([])).toBe('');
  });

  it('빈 목록이면 경계도 내지 않는다 (첨부 없는 기억과 같은 출력)', () => {
    expect(fenceServerNotes(attachmentNoteLines(1, []))).toBe('');
    expect(fenceServerNotes(attachmentNoteLines(1, undefined))).toBe('');
  });

  it('앞 한 줄과 호출마다 새로 뽑은 16자리 hex 표시 한 쌍으로 줄을 감싼다', () => {
    const a = fenceServerNotes(['1번 기억 첨부 1: "/home/me/a.jpg"']);
    const b = fenceServerNotes(['1번 기억 첨부 1: "/home/me/a.jpg"']);
    const tag = a.match(/<memento-note-([0-9a-f]{16})>/)?.[1];
    expect(tag).toBeDefined();
    expect(tag).not.toBe(b.match(/<memento-note-([0-9a-f]{16})>/)?.[1]);
    const lines = a.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('서버가 확인한 표시');
    expect(lines[1]).toBe(`<memento-note-${tag}>`);
    expect(lines[2]).toBe('1번 기억 첨부 1: "/home/me/a.jpg"');
    expect(lines[3]).toBe(`</memento-note-${tag}>`);
  });

  it('줄 안의 줄 구분 글자는 U+FFFD 로 바꾼다', () => {
    const fenced = fenceServerNotes(['a\u2028b\u0085c\u2029d']);
    expect(fenced.split('\n')).toHaveLength(4);
    expect(fenced).toContain('a\uFFFDb\uFFFDc\uFFFDd');
  });
});
