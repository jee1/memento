import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mementoConfig } from '../../../shared/config/index.js';
import {
  closeSupersedeTestDb,
  createSupersedeTestDb,
  fakeChatPort,
  insertSeedMemory,
  isoDaysAgo,
  judgeReply,
} from '../../../domains/memory/supersede/__tests__/supersede-test-support.js';
import { SUPERSEDE_PROMPT_VERSION } from '../../../domains/memory/supersede/supersede-judge.js';
import { runSupersedeCandidateScan } from '../handlers/batch-scheduler-supersede-handlers.js';
import type { BatchSchedulerRunContext } from '../handlers/batch-scheduler-run-context.js';

const resolveLlm = vi.hoisted(() => vi.fn());
vi.mock('../../../domains/memory/supersede/supersede-llm-resolver.js', () => ({ resolveSupersedeLlm: resolveLlm }));

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('runSupersedeCandidateScan 자동 적용 (#1940)', () => {
  let db: Database.Database;
  const saved = {
    apply: mementoConfig.supersedeApplyEnabled,
    auto: mementoConfig.supersedeAutoApplyEnabled,
    episodic: mementoConfig.supersedeAutoApplyEpisodic,
  };

  const run = () =>
    runSupersedeCandidateScan({
      db,
      config: { supersedeCandidateScanEnabled: true, supersedeDailyBudgetUsd: null },
      log: () => undefined,
    } as unknown as BatchSchedulerRunContext);
  const pointer = () =>
    (db.prepare("SELECT superseded_by FROM memory_item WHERE id = 'old'").get() as { superseded_by: string | null })
      .superseded_by;

  beforeEach(async () => {
    resolveLlm.mockResolvedValue(null);
    db = await createSupersedeTestDb();
    const oldText = '회의실은 3층에 있다.';
    const newText = '회의실을 4층으로 옮겼다. 이제 4층이다.';
    insertSeedMemory(db, { id: 'old', content: oldText, createdAt: isoDaysAgo(10) });
    insertSeedMemory(db, { id: 'new', content: newText, createdAt: isoDaysAgo(1) });
    const id = randomUUID();
    db.prepare(
      `INSERT INTO memory_supersede_candidate (
         id, old_memory_id, new_memory_id, owner_id, project_id, privacy_scope, memory_type, verdict,
         rationale, evidence_quote, old_evidence_quote, old_content_sha256, new_content_sha256, provider, model,
         prompt_version, input_hash, llm_logical_request_id, created_at
       ) VALUES (?, 'old', 'new', NULL, NULL, 'private', 'semantic', 'confirmed', '근거', '회의실을 4층으로 옮겼다',
                 '회의실은 3층에 있다', ?, ?, 'gemini', 'm', ?, ?, NULL, ?)`,
    ).run(id, sha256(oldText), sha256(newText), SUPERSEDE_PROMPT_VERSION, id, new Date().toISOString());
  });

  afterEach(() => {
    mementoConfig.supersedeApplyEnabled = saved.apply;
    mementoConfig.supersedeAutoApplyEnabled = saved.auto;
    mementoConfig.supersedeAutoApplyEpisodic = saved.episodic;
    closeSupersedeTestDb(db);
  });

  it('LLM 이 없어도 쌓인 확정 후보를 자동 적용하고 결과를 details 에 남긴다', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    mementoConfig.supersedeAutoApplyEnabled = true;

    const result = await run();

    expect(result.success).toBe(true);
    expect(pointer()).toBe('new');
    expect(result.details).toMatchObject({ status: 'not_configured', autoApply: { considered: 1, applied: 1 } });
  });

  it('LLM 초기화가 예외를 던져도 자동 적용은 돌고 잡은 실패로 기록한다', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    mementoConfig.supersedeAutoApplyEnabled = true;
    resolveLlm.mockRejectedValue(new Error('llm 설정 깨짐'));

    const result = await run();

    expect(pointer()).toBe('new');
    expect(result.success).toBe(false);
    expect(result.errors).toEqual(['llm 설정 깨짐']);
    expect(result.details).toMatchObject({ autoApply: { applied: 1 } });
  });

  it('옛 판 확정은 지금 판으로 다시 판정한 뒤 같은 실행에서 적용한다 (#1982)', async () => {
    mementoConfig.supersedeApplyEnabled = true;
    mementoConfig.supersedeAutoApplyEnabled = true;
    db.prepare("UPDATE memory_supersede_candidate SET prompt_version = 'supersede-v3-x'").run();
    const port = fakeChatPort(() => judgeReply('confirmed', '층이 바뀌었다', '회의실을 4층으로 옮겼다', '회의실은 3층에 있다'));
    resolveLlm.mockResolvedValue({ port, model: 'm' });

    const result = await run();

    expect(result.details).toMatchObject({ rejudged: 1, autoApply: { applied: 1 } });
    expect(pointer()).toBe('new');
  });

  it.each([
    ['자동 적용 설정이 꺼져 있으면', false, false],
    ['적용 설정이 꺼져 있으면', true, false],
  ])('%s 적용하지 않는다', async (_name, auto, apply) => {
    mementoConfig.supersedeApplyEnabled = apply;
    mementoConfig.supersedeAutoApplyEnabled = auto;

    const result = await run();

    expect(pointer()).toBeNull();
    expect(result.details).not.toHaveProperty('autoApply');
  });
});
