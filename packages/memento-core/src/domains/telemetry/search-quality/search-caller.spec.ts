import { describe, expect, it } from 'vitest';
import { parseSearchCaller, searchCallerExtra } from './search-caller.js';

describe('parseSearchCaller', () => {
  it.each(['hook', 'model'])('허용 값 %j 를 받는다', (raw) => {
    expect(parseSearchCaller(raw)).toBe(raw);
  });

  it.each(['', 'HOOK', ' hook', 'hooks', 'agent-1', 'hook; drop table', 'x'.repeat(500), undefined, null, 1, ['hook']])(
    '허용 목록 밖의 값 %j 은 버린다',
    (raw) => {
      expect(parseSearchCaller(raw)).toBeUndefined();
    },
  );
});

describe('searchCallerExtra', () => {
  it('표시가 없으면 model 로 센다', () => {
    expect(searchCallerExtra('recall', undefined)).toEqual({ caller: 'model', tool: 'recall' });
  });

  it('표시가 있으면 그대로 남긴다', () => {
    expect(searchCallerExtra('memory_injection', 'hook')).toEqual({ caller: 'hook', tool: 'memory_injection' });
  });
});
