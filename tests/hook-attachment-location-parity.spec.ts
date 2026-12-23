import { describe, expect, it } from 'vitest';
import { parseRecallItems, renderContext } from '../packages/memento-agent-integration/src/claude-code/directives/select.js';
import { caseId, injId } from '../packages/memento-agent-integration/src/claude-code/directives/types.js';
import { holdsLocationLine } from '../packages/memento-core/src/shared/utils/attachment-egress.js';
import { attachmentLocationLines } from '../packages/memento-core/src/domains/memory/tools/attachment-locations.js';

/**
 * 지침 훅은 core 에 의존하지 않아 첨부 위치 줄을 스스로 그린다. 그 줄은 core 의 attachmentLocationLines 와 같은 글이어야 한다.
 * 다르면 그 줄이 옮겨 적힌 세션 기록을 core 가 첨부를 읽은 것으로 알아보지 못한다 (#1937).
 */
type State = 'present' | 'missing' | 'changed';
type Transcription = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
type Described = 'queued' | 'running' | 'done' | 'failed';

interface Combo {
  readonly state?: State;
  readonly transcription?: Transcription;
  readonly described?: Described;
}

const HOST_PATH = '/받는 폴더/a "b".jpg';

const hookLines = (id: string, combo: Combo) => {
  const view = { index: 2, kind: 'image', path: 'a.jpg', host_path: HOST_PATH, sha256: 'a'.repeat(64), ...combo };
  const candidates = parseRecallItems({ items: [{ memory_id: id, content: '사례', final_score: 1, attachments: [view] }] });
  return renderContext(injId('i'), null, candidates, [])
    .split('\n').slice(2, -1).map((line) => line.trim());
};

const coreLines = (id: string, combo: Combo) => {
  const view = { index: 2, kind: 'image', path: 'a.jpg', host_path: HOST_PATH, sha256: 'a'.repeat(64), ...combo };
  return attachmentLocationLines(id, [view]).map((line) => line.trim());
};

const IDS = ['mem_1798029185316_cu0zojxhs', 'old brief 1', 'x"첨부', 'a'.repeat(129), 'ctl\u007f\u0085\u2028\n x'];

const COMBOS: readonly [string, Combo][] = [
  ['present', { state: 'present' }],
  ['missing', { state: 'missing' }],
  ['changed', { state: 'changed' }],
  ['없음', {}],
  ['transcription queued', { transcription: 'queued' }],
  ['transcription running', { transcription: 'running' }],
  ['transcription done', { transcription: 'done' }],
  ['transcription failed', { transcription: 'failed' }],
  ['transcription cancelled', { transcription: 'cancelled' }],
  ['described queued', { described: 'queued' }],
  ['described running', { described: 'running' }],
  ['described done', { described: 'done' }],
  ['described failed', { described: 'failed' }],
  ['state 없이 transcription 만', { state: undefined, transcription: 'running' }],
  ['state 없이 transcription 과 described', { state: undefined, transcription: 'running', described: 'failed' }],
  ['셋 다', { state: 'present', transcription: 'done', described: 'failed' }],
];

describe('지침 훅의 첨부 위치 줄 (core, memento-agent-integration)', () => {
  it.each(COMBOS)('상태 조합 %s 에서 core 와 같은 글을 내고 세션 기록에서 알아본다', (_label, combo) => {
    for (const id of IDS) {
      const [line, ...rest] = hookLines(id, combo);
      expect(rest).toEqual([]);
      expect(line).toBe(coreLines(id, combo)[0]);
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
