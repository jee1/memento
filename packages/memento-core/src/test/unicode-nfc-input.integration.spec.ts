import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  createMementoCore,
  createToolContext,
  executeTool,
  type MementoCoreInstance,
} from '../index.js';
import { DatabaseUtils } from '../shared/utils/database.js';

/**
 * 같은 글의 NFC 판(한 음절 한 글자)과 NFD 판(자모, 결합 부호 따로)이 도구 입력에서 한 꼴이 되는지 본다.
 * 한글 NFD 는 unicode61 토큰이 자모로 갈려 NFC 검색어와 안 맞는다. 라틴 é 는 unicode61 이 같은 토큰으로 접는다.
 */
const SCRIPTS = [
  { name: '한글', text: '사과나무 정원 물주기 기록', word: '사과나무', legacy: '배나무 가지치기 일지', legacyWord: '배나무' },
  // preprocessQuery 는 [a-zA-Z0-9가-힣] 밖 글자를 지운다(é 포함, 이 변경과 무관). 지우고도 접두가 남는 낱말을 쓴다
  { name: 'latin', text: 'crème brûlée façade naïve', word: 'façade', legacy: 'déjà façonné', legacyWord: 'façonné' },
] as const;

const nfd = (s: string) => s.normalize('NFD');

let core: MementoCoreInstance;

async function call(name: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await executeTool(name, params, createToolContext(core.db, core.services));
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

/** 시험 설정의 모의 임베딩은 모든 행을 비슷하게 본다. 텍스트 레인만 보려고 hybrid 를 끈다 */
async function recallIds(query: string): Promise<string[]> {
  const payload = await call('recall', { query, type: 'semantic', limit: 20, enable_hybrid: false });
  return ((payload.items ?? []) as Array<{ id: string }>).map((item) => item.id);
}

function storedContent(id: string): string {
  return (core.db.prepare('SELECT content FROM memory_item WHERE id = ?').get(id) as { content: string }).content;
}

beforeAll(async () => {
  core = await createMementoCore({ dbPath: ':memory:' });
}, 60_000);

afterAll(async () => {
  await core.services.batchScheduler?.stop();
  closeDatabase(core.db);
});

describe('NFC input boundary with deep input', () => {
  it('handles a 4000-deep trigger context like before this change instead of an internal error', async () => {
    let deep: unknown = nfd('선생');
    for (let i = 0; i < 4000; i++) deep = i % 2 ? { a: deep } : [deep];
    const result = await executeTool(
      'recall',
      { query: nfd('깊은 인자 시험'), type: 'procedural', match_trigger_conditions: true, context: { deep } },
      createToolContext(core.db, core.services),
    );
    expect(result.isError).toBeFalsy();
    expect(Array.isArray((JSON.parse(result.content[0]!.text) as { items: unknown[] }).items)).toBe(true);
  });
});

describe('old NFD rows in the text lane', () => {
  it('ranks rows matched only through the NFD form behind every NFC match (same text copy, final-consonant false hit)', async () => {
    const nfcIds: string[] = [];
    for (const text of ['느티나무 심기 계획', '느티나무 물주기 기록', '느티나무 가지치기']) {
      nfcIds.push((await call('remember', { type: 'semantic', content: text })).memory_id as string);
    }
    // 이 변경 전에 NFD 로 저장된 행: 같은 글의 사본과, 받침만 달라 NFD 접두(느티나무*)에 맞는 오탐
    const legacy = [['legacy-nfd-copy', '느티나무 심기 계획'], ['legacy-nfd-false-hit', '느티나물 무침 레시피']] as const;
    for (const [id, text] of legacy) {
      DatabaseUtils.run(core.db, `INSERT INTO memory_item (id, type, content, importance) VALUES (?, 'semantic', ?, 0.5)`, [id, nfd(text)]);
    }
    const payload = await call('recall', { query: '느티나무', type: 'semantic', limit: 20, enable_hybrid: false });
    const items = (payload.items ?? []) as Array<{ id: string; final_score: number }>;
    const ids = items.map((item) => item.id);
    const score = (id: string) => items.find((item) => item.id === id)!.final_score;
    const lastNfc = Math.max(...nfcIds.map((id) => ids.indexOf(id)));
    expect(nfcIds.every((id) => ids.includes(id))).toBe(true);
    for (const [id] of legacy) {
      expect(ids).toContain(id);
      expect(ids.indexOf(id)).toBeGreaterThan(lastNfc);
      // hybrid 융합에서도 NFC 정답과 겨루지 않게 텍스트 점수가 0 에 가깝다(이 변경 전에는 아예 안 맞아 0)
      expect(score(id)).toBeLessThan(0.1);
    }
    expect(Math.min(...nfcIds.map(score))).toBeGreaterThan(0.5);
  });
});

describe.each(SCRIPTS)('NFC input boundary ($name)', (script) => {
  let nfcId: string;
  let nfdId: string;

  beforeAll(async () => {
    nfcId = (await call('remember', { type: 'semantic', content: `${script.text} 첫째` })).memory_id as string;
    nfdId = (await call('remember', { type: 'semantic', content: nfd(`${script.text} 둘째`) })).memory_id as string;
  });

  it('stores remembered NFD content as NFC', () => {
    expect(storedContent(nfcId)).toBe(`${script.text} 첫째`);
    expect(storedContent(nfdId)).toBe(`${script.text} 둘째`);
  });

  it('finds NFC-stored and NFD-stored memories with an NFC query', async () => {
    const ids = await recallIds(script.word);
    expect(ids).toContain(nfcId);
    expect(ids).toContain(nfdId);
  });

  it('finds NFC-stored and NFD-stored memories with an NFD query', async () => {
    const ids = await recallIds(nfd(script.word));
    expect(ids).toContain(nfcId);
    expect(ids).toContain(nfdId);
  });

  it('treats the NFD form of an existing memory as the same content', async () => {
    const again = await call('remember', { type: 'semantic', content: nfd(`${script.text} 첫째`) });
    expect(again.memory_id).toBe(nfcId);
    expect(again.reconfirmed).toBeDefined();
  });

  it('keeps equality-matched identifiers (project_id, tags) as given until old rows are rewritten', async () => {
    const saved = await call('remember', {
      type: 'semantic',
      content: `${script.text} 셋째`,
      project_id: nfd(`${script.word} 프로젝트`),
      tags: [nfd(script.word)],
    });
    const row = core.db.prepare('SELECT project_id, tags FROM memory_item WHERE id = ?').get(saved.memory_id) as {
      project_id: string;
      tags: string;
    };
    expect(row.project_id).toBe(nfd(`${script.word} 프로젝트`));
    expect(JSON.parse(row.tags)).toEqual([nfd(script.word)]);
  });

  it('finds a memory stored as NFD before this change with an NFC query', async () => {
    const legacyId = `legacy-nfd-${script.name}`;
    DatabaseUtils.run(core.db, `INSERT INTO memory_item (id, type, content, importance) VALUES (?, 'semantic', ?, 0.5)`, [
      legacyId,
      nfd(script.legacy),
    ]);
    expect(await recallIds(script.legacyWord)).toContain(legacyId);
  });

  it('reconfirms a memory stored as NFD before this change when the same text comes in again', async () => {
    const text = `${script.legacy} 다시`;
    // remember 로 만든 행을 NFD 바이트로 되돌려 이 변경 전에 저장된 행을 흉내 낸다(같은 owner, 공개 범위)
    const legacyId = (await call('remember', { type: 'semantic', content: text })).memory_id;
    DatabaseUtils.run(core.db, `UPDATE memory_item SET content = ? WHERE id = ?`, [nfd(text), legacyId]);
    const again = await call('remember', { type: 'semantic', content: nfd(text) });
    expect(again.memory_id).toBe(legacyId);
    expect(again.reconfirmed).toBeDefined();
  });

  it('reconfirms an old NFD row that keeps a compatibility ideograph', async () => {
    const text = `\u{F90A} ${script.legacy} 한자`;
    const legacyId = (await call('remember', { type: 'semantic', content: text })).memory_id;
    // macOS 는 호환 한자를 분해하지 않는다. 옛 행은 호환 한자와 NFD 글이 섞인 바이트다
    DatabaseUtils.run(core.db, `UPDATE memory_item SET content = ? WHERE id = ?`, [`\u{F90A} ${nfd(`${script.legacy} 한자`)}`, legacyId]);
    const again = await call('remember', { type: 'semantic', content: text });
    expect(again.memory_id).toBe(legacyId);
  });

  it('brings the memory stored as NFD before this change into memory_injection for an NFC query', async () => {
    const payload = await call('memory_injection', { query: script.legacyWord, importance_threshold: 0 });
    expect(String(payload.message)).toContain(nfd(script.legacy));
  });
});
