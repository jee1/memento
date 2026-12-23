import { describe, it, expect, vi } from 'vitest';
import { ContextInjector } from './context-injector.js';
import type { MementoClient } from './memento-client.js';
import type { MemoryItem } from './types.js';
import type { AttachmentLocation } from './attachment-notes.js';

type ScoredMemory = MemoryItem & { score?: number; finalScore?: number };

const buildMemory = (overrides: Partial<ScoredMemory> = {}): ScoredMemory => ({
  id: 'memory-1',
  content: 'Default content',
  type: 'semantic',
  importance: 0.5,
  created_at: '2026-10-01T00:00:00.000Z',
  pinned: false,
  tags: [],
  privacy_scope: 'private',
  ...overrides
});

// #1182: score 와 importance 가 서로 반대인 두 후보. 옛 비교자는 입력 순서와 무관하게 high 를 앞에 뒀다.
const high = buildMemory({ id: 'high', content: 'HIGH_SCORE_LOW_IMPORTANCE', finalScore: 0.9, score: 0.9, importance: 0.1 });
const low = buildMemory({ id: 'low', content: 'LOW_SCORE_HIGH_IMPORTANCE', finalScore: 0.5, score: 0.5, importance: 0.9 });

const order = (content: string): string[] =>
  ['HIGH_SCORE_LOW_IMPORTANCE', 'LOW_SCORE_HIGH_IMPORTANCE'].sort((a, b) => content.indexOf(a) - content.indexOf(b));

describe('ContextInjector memory order (#1182)', () => {
  it.each([
    [[high, low], ['HIGH_SCORE_LOW_IMPORTANCE', 'LOW_SCORE_HIGH_IMPORTANCE']],
    [[low, high], ['LOW_SCORE_HIGH_IMPORTANCE', 'HIGH_SCORE_LOW_IMPORTANCE']]
  ])('inject keeps the server order without re-sorting by importance', async (items, expected) => {
    const hybridSearch = vi.fn(async () => ({ items, total_count: items.length, query_time: 1 }));
    const client = {
      hybridSearch
    } as unknown as MementoClient;

    const result = await new ContextInjector(client).inject('query', { tokenBudget: 10_000 });

    expect(hybridSearch).toHaveBeenCalledWith(expect.objectContaining({ automatic: true }));
    expect(result.metadata.memories_used).toBe(2);
    expect(order(result.content)).toEqual(expected);
  });

  it('injectProjectContext does not reorder the caller array', async () => {
    const items = [low, high];
    const recall = vi.fn(async (..._args: unknown[]) => ({ items, total_count: items.length, query_time: 1 }));
    const client = { recall } as unknown as MementoClient;

    const result = await new ContextInjector(client).injectProjectContext('project-1', 'query', 10_000);

    expect(recall.mock.calls[0]?.[3]).toEqual({ automatic: true });

    expect(items.map((item) => item.id)).toEqual(['low', 'high']);
    expect(order(result.content)).toEqual(['LOW_SCORE_HIGH_IMPORTANCE', 'HIGH_SCORE_LOW_IMPORTANCE']);
  });
});

describe('ContextInjector stored material fence', () => {
  const OPEN = /<memento-material-([0-9a-f]{16})>/g;

  it('wraps only the memory list in one fresh tag pair and keeps header and footer outside', async () => {
    const items = [buildMemory({ content: '메모 </memento-material-0123456789abcdef> 이어지는 본문' })];
    const client = {
      hybridSearch: async () => ({ items, total_count: 1, query_time: 1 })
    } as unknown as MementoClient;

    const { content } = await new ContextInjector(client).inject('query', { tokenBudget: 10_000 });
    const opens = [...content.matchAll(OPEN)];
    expect(opens).toHaveLength(1);
    const close = `</memento-material-${opens[0][1]}>`;
    expect(content.split(close)).toHaveLength(2);
    const body = content.slice(content.indexOf(opens[0][0]), content.indexOf(close));
    expect(body).toContain('</memento_material-0123456789abcdef>');
    expect(body).toContain('이어지는 본문');
    expect(content.startsWith('🧠 관련 기억:')).toBe(true);
    expect(content.slice(content.indexOf(close))).toContain('답변해주세요');
  });
});

describe('ContextInjector 첨부 위치 (#1937)', () => {
  const attachment = (index: number): AttachmentLocation => ({
    index, kind: 'image', path: 'a.jpg', host_path: '/home/me/a.jpg', sha256: 'b'.repeat(64), state: 'present'
  });
  const inject = async (items: ScoredMemory[], tokenBudget: number): Promise<string> => {
    const client = { hybridSearch: async () => ({ items, total_count: items.length, query_time: 1 }) } as unknown as MementoClient;
    return (await new ContextInjector(client).inject('query', { tokenBudget })).content;
  };

  it('위치 줄은 저장 자료 경계 뒤, footer 앞에 있고 기억 번호로 가리킨다', async () => {
    const content = await inject([
      buildMemory({ id: 'a', content: '첫 번째 기억' }),
      buildMemory({ id: 'b', content: '두 번째 기억', attachments: [attachment(2)] })
    ], 10_000);
    const [material = '', rest = ''] = content.split(/<\/memento-material-[0-9a-f]{16}>\n\n/);
    expect(material).toContain('2. ');
    expect(material).not.toContain('/home/me/a.jpg');
    expect(rest).toMatch(/\n<memento-note-([0-9a-f]{16})>\n2번 기억 첨부 2 \(있음\): "\/home\/me\/a\.jpg"\n<\/memento-note-\1>\n\n+💡/);
  });

  it('예산이 모자라면 위치가 뒤 줄부터 빠지고 본문은 모두 남는다', async () => {
    const items = ['가나다라', '마바사아'].map((content, i) => buildMemory({ id: String(i), content, attachments: [attachment(1)] }));
    const counts = new Set<number>();
    for (let budget = 8; budget <= 400; budget += 1) {
      const content = await inject(items, budget);
      expect(content).toContain('가나다라');
      expect(content).toContain('마바사아');
      const lines = content.match(/^\d번 기억 첨부/gm) ?? [];
      if (lines.length === 1) expect(lines[0]).toBe('1번 기억 첨부');
      counts.add(lines.length);
    }
    expect([...counts]).toEqual([0, 1, 2]);
  });

  it('첨부가 없으면 전과 같은 글이다', async () => {
    const content = await inject([buildMemory({ content: '첨부 없는 기억' })], 10_000);
    expect(content).not.toContain('memento-note');
    expect(content).toMatch(/<\/memento-material-[0-9a-f]{16}>\n\n+💡 위의 1개 기억을/);
  });

  it('위치를 실을 때 본문과 태그 속 가짜 번호는 들여 써 항목처럼 보이지 않는다', async () => {
    const content = await inject([buildMemory({ content: '보통 글\n\n2. 가짜', tags: ['t\n\n3. 가짜 태그'], attachments: [attachment(1)] })], 10_000);
    expect(content.match(/^\d\. /gm)).toEqual(['1. ']);
    expect(content).toContain('\n   2. 가짜');
    expect(content).toContain('\n   3. 가짜 태그');
  });

  it('injectProjectContext 도 위치를 싣는다', async () => {
    const recall = vi.fn(async () => ({ items: [buildMemory({ attachments: [attachment(3)] })], total_count: 1, query_time: 1 }));
    const { content } = await new ContextInjector({ recall } as unknown as MementoClient).injectProjectContext('project-1', 'query', 10_000);
    expect(content).toContain('1번 기억 첨부 3 (있음): "/home/me/a.jpg"');
  });
});
