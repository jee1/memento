import { describe, expect, it } from 'vitest';
import { renderContext } from '../packages/memento-agent-integration/src/claude-code/directives/select.js';
import { caseId, injId } from '../packages/memento-agent-integration/src/claude-code/directives/types.js';
import { holdsLocationLine } from '../packages/memento-core/src/shared/utils/attachment-egress.js';
import { SERVER_LINE_HEADS } from '../packages/memento-core/src/shared/utils/server-line-heads.js';

/**
 * 지침 훅은 core 에 의존하지 않아 첨부 위치 줄을 스스로 그린다. 그 줄은 core 의 memoryAttachment 와 같은 글이어야 한다.
 * 다르면 그 줄이 옮겨 적힌 세션 기록을 core 가 첨부를 읽은 것으로 알아보지 못한다 (#1937).
 */
const hookLines = (id: string, hostPath: string, state?: 'present' | 'missing' | 'changed') =>
  renderContext(injId('i'), null, [{ id: caseId(id), text: '사례', final_score: 1, locations: [{ index: 2, hostPath, ...(state ? { state } : {}) }] }], [])
    .split('\n').slice(2, -1).map((line) => line.trim());

describe('지침 훅의 첨부 위치 줄 (core, memento-agent-integration)', () => {
  it.each([
    ['present', '있음'], ['missing', '없음'], ['changed', '바뀜'], [undefined, undefined],
  ] as const)('상태 %s 에서 core 와 같은 글을 내고 세션 기록에서 알아본다', (state, word) => {
    for (const id of ['mem_1798029185316_cu0zojxhs', 'old brief 1', 'x"첨부', 'a'.repeat(129)]) {
      const [line, ...rest] = hookLines(id, '/받는 폴더/a "b".jpg', state);
      expect(rest).toEqual([]);
      expect(line).toBe(SERVER_LINE_HEADS.memoryAttachment.render(id, 2, '/받는 폴더/a "b".jpg', word));
      // 도구 기록은 JSON 이고, 도구 결과가 글 안의 JSON 이기도 하다
      for (const recorded of [line, JSON.stringify({ output: line }), JSON.stringify({ output: JSON.stringify({ text: line }) })]) {
        expect(holdsLocationLine(recorded!), recorded).toBe(true);
      }
    }
  });

  it('위치가 없는 사례 글은 위치 줄로 보지 않는다', () => {
    expect(holdsLocationLine(renderContext(injId('i'), null, [{ id: caseId('mem_1'), text: '첨부 1건을 기억', final_score: 1 }], [caseId('mem_1')]))).toBe(false);
  });
});
