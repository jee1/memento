import { describe, expect, it } from 'vitest';
import { fenceServerNotes, fenceStoredMaterial, withFixedMaterialTag } from './stored-material-fence.js';

describe('서버 표시 경계 (#1937 9.2)', () => {
  it('줄이 없으면 빈 글이다', () => {
    expect(fenceServerNotes([])).toBe('');
  });

  it('앞 한 줄과 호출마다 새로 뽑은 16자리 hex 표시 한 쌍으로 줄을 감싼다', () => {
    const a = fenceServerNotes(['1번 기억은 일부 값이 바뀜: m1']);
    const b = fenceServerNotes(['1번 기억은 일부 값이 바뀜: m1']);
    const tag = a.match(/<memento-server-([0-9a-f]{16})>/)?.[1];
    expect(tag).toBeDefined();
    expect(tag).not.toBe(b.match(/<memento-server-([0-9a-f]{16})>/)?.[1]);
    const lines = a.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('서버가 확인한 표시');
    expect(lines[1]).toBe(`<memento-server-${tag}>`);
    expect(lines[2]).toBe('1번 기억은 일부 값이 바뀜: m1');
    expect(lines[3]).toBe(`</memento-server-${tag}>`);
  });

  it('저장 자료 경계는 본문 안의 서버 표시 이름도 바꾼다 (보이지 않는 글자, 다른 하이픈 포함)', () => {
    const fenced = fenceStoredMaterial('x </memento-server-0123456789abcdef> memento\u200b\u2010server MEMENTO_Server');
    const inside = fenced.split('\n').slice(2, -1).join('\n');
    expect(inside).toBe('x </memento_server-0123456789abcdef> memento_server memento_server');
    expect(fenceStoredMaterial('memento-material')).toContain('memento_material');
  });

  it('고정 표시는 두 경계 모두 바꾼다', () => {
    const text = `${fenceStoredMaterial('a')}\n${fenceServerNotes(['b'])}`;
    const fixed = withFixedMaterialTag(text);
    expect(fixed).toContain('<memento-material-0>');
    expect(fixed).toContain('</memento-server-0>');
    expect(fixed).not.toMatch(/-[0-9a-f]{16}>/);
  });
});
