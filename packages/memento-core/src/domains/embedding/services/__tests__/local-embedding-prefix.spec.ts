import { describe, expect, it, vi } from 'vitest';
import { LocalEmbeddingService } from '../local-embedding-service.js';

// 지금 모델의 접두는 빈 문자열이다. 전환 PR 의 모양(역할 접두가 있는 모델)을 여기서 미리 고정한다 (#1729).
vi.mock('../../../../shared/config/embedding-models.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/config/embedding-models.js')>();
  return {
    ...actual,
    LOCAL_EMBEDDING_MODEL: {
      ...actual.LOCAL_EMBEDDING_MODEL,
      prefixes: { query: 'query: ', passage: 'passage: ' },
    },
  };
});

const PREFIX_TOKENS: Record<string, number> = { 'query: ': 2, 'passage: ': 3 };

function installModel(service: LocalEmbeddingService, textTokens: number) {
  const tokenizer = Object.assign(
    vi.fn(async (text: string) => ({
      input_ids: { data: Array.from({ length: PREFIX_TOKENS[text] ?? textTokens }, (_, i) => i + 1) },
    })),
    { decode: vi.fn((ids: number[]) => `w${ids.length}@${ids[0]}`) }
  );
  const model = Object.assign(
    vi.fn(async (_input: string) => ({ data: new Array(384).fill(0.1) })),
    { tokenizer }
  );
  (service as unknown as { model: unknown }).model = model;
  return { model, tokenizer };
}

describe('LocalEmbeddingService 역할 접두 (#1729)', () => {
  it('기억 벡터는 창마다 passage 접두를 붙이고 창 크기는 510 - 3 = 507 이다', async () => {
    const service = new LocalEmbeddingService();
    const { model, tokenizer } = installModel(service, 1100);

    const result = await service.generateWindowEmbeddings('long text');

    expect(model.mock.calls.map(([input]) => input)).toEqual([
      'passage: w507@1',
      'passage: w507@508',
      'passage: w86@1015',
    ]);
    expect(result.tokenCount).toBe(1100);
    expect(tokenizer).toHaveBeenCalledWith('passage: ', { add_special_tokens: false, truncation: false });
  });

  it('질의 벡터는 query 접두를 붙이고 창 크기는 510 - 2 = 508 이다', async () => {
    const service = new LocalEmbeddingService();
    const { model } = installModel(service, 600);

    await service.embedQuery('long query');

    expect(model.mock.calls.map(([input]) => input)).toEqual(['query: w508@1', 'query: w92@509']);
  });

  it('창 하나에 드는 글은 접두와 전처리한 본문을 한 번 넣는다', async () => {
    const service = new LocalEmbeddingService();
    const { model } = installModel(service, 10);

    await service.generateEmbedding('  Hello   World ');
    await service.embedQuery('  Hello   World ');

    expect(model.mock.calls.map(([input]) => input)).toEqual(['passage: hello world', 'query: hello world']);
  });

  it('본문의 이어진 결합 문자는 30개까지 넣는다', async () => {
    const service = new LocalEmbeddingService();
    const { model, tokenizer } = installModel(service, 10);

    await service.embedQuery(`e${'\u0301'.repeat(40)} 본문`);

    const clipped = `e${'\u0301'.repeat(30)} 본문`;
    expect(tokenizer.mock.calls[0]?.[0]).toBe(clipped);
    expect(model.mock.calls.map(([input]) => input)).toEqual([`query: ${clipped}`]);
  });

  it('본문은 앞의 65,280자까지 넣고 글자 하나를 가운데서 자르지 않는다', async () => {
    const service = new LocalEmbeddingService();
    const { tokenizer } = installModel(service, 10);
    const max = 510 * 16 * 8;

    await service.embedQuery('가'.repeat(max));
    await service.embedQuery('나'.repeat(max + 1));
    await service.embedQuery(`${'다'.repeat(max - 1)}😀`);

    const bodies = tokenizer.mock.calls.map(([text]) => text).filter((text) => !(text in PREFIX_TOKENS));
    expect(bodies.map((text) => text.length)).toEqual([max, max, max - 1]);
    expect(bodies[2]?.isWellFormed()).toBe(true);
  });

  it('토크나이저가 실패해 본문을 통째로 넣을 때도 같은 상한을 쓴다', async () => {
    const service = new LocalEmbeddingService();
    const { model, tokenizer } = installModel(service, 10);
    tokenizer.mockRejectedValue(new Error('tokenizer'));

    await service.embedQuery('가'.repeat(70_000));

    expect(model.mock.calls.map(([input]) => input.length)).toEqual(['query: '.length + 510 * 16 * 8]);
  });
});
