import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDatabase } from '../../test/helpers/test-database.js';
import { mementoConfig } from '../shared/config/index.js';
import type { ToolContext } from '../tools/types.js';
import type { FailureEvent } from '../shared/types/failure-event.js';
import type { MemoryEmbeddingService } from '../domains/embedding/services/memory-embedding-service.js';
import { FailureDetector } from '../domains/monitoring/services/failure-detector.js';
import { determineMergeStrategy } from '../domains/memory/procedural/procedural-memory-similarity.js';
import { RememberTool } from '../domains/memory/remember/remember-tool.js';
import { AsyncTaskQueue } from './async-optimizer.js';
import { ReflexionReflectionRecorder } from './reflexion-reflection-recorder.js';
import { ReflexionProceduralMemoryService } from './reflexion-procedural-memory-service.js';

const STEPS = '["단계 1","단계 2"]';
// 사건(recall 실패, task_goal 배포 업데이트)에서 규칙 추출이 내는 이름과 같다
const EXTRACTED = { workflow_name: '배포 업데이트', skill_name: 'recall', task_goal: '배포 업데이트', steps: STEPS };
const SCOPE_A = { ownerId: 'owner-a', projectId: 'project-a' };

describe('reflexion 절차 기억의 owner, project 범위', () => {
  let db: Database.Database;
  const saved = { ...mementoConfig };
  const embedding = { createAndStoreEmbedding: vi.fn().mockResolvedValue({ provider: 'tfidf' }) };

  function insertProcedure(id: string, fields: { owner: string | null; project: string | null; source?: string | null; deleted?: boolean; content?: string }) {
    db.prepare(`INSERT INTO memory_item (id, type, content, task_goal, workflow_name, skill_name, steps, importance, privacy_scope,
        owner_id, project_id, source, is_deleted)
      VALUES (?, 'procedural', ?, ?, ?, ?, ?, 0.7, 'private', ?, ?, ?, ?)`).run(
      id, fields.content ?? `${id} 본문`, EXTRACTED.task_goal, EXTRACTED.workflow_name, EXTRACTED.skill_name, STEPS,
      fields.owner, fields.project, fields.source === undefined ? 'reflexion' : fields.source, fields.deleted ? 1 : 0,
    );
  }

  function recorder(): ReflexionReflectionRecorder {
    const service = new ReflexionProceduralMemoryService(db, embedding as unknown as MemoryEmbeddingService);
    return new ReflexionReflectionRecorder(db, service, 60000);
  }

  function failureEvent(scope: FailureEvent['scope']): FailureEvent {
    const detector = new FailureDetector(new AsyncTaskQueue(1, 1));
    const event = detector.detectToolError('recall', new Error('boom'), { query: 'x', task_goal: EXTRACTED.task_goal }).event!;
    return scope ? { ...event, scope } : event;
  }

  const contentOf = (id: string) => (db.prepare('SELECT content FROM memory_item WHERE id = ?').get(id) as { content: string }).content;
  const notesOf = (id: string) => (db.prepare('SELECT reflection_notes FROM memory_item WHERE id = ?').get(id) as { reflection_notes: string | null }).reflection_notes;

  beforeEach(async () => {
    db = await setupTestDatabase();
    Object.assign(mementoConfig, { reflexionObservationOnly: false, proceduralExtractionStrategy: 'rule' });
  });

  afterEach(() => {
    Object.assign(mementoConfig, saved);
    db.close();
  });

  it('병합 후보는 같은 owner, project 의 살아 있는 reflexion 행만이다', async () => {
    insertProcedure('other-owner', { owner: 'owner-b', project: 'project-a' });
    insertProcedure('other-project', { owner: 'owner-a', project: 'project-b' });
    insertProcedure('deleted', { owner: 'owner-a', project: 'project-a', deleted: true });
    insertProcedure('saved-by-remember', { owner: 'owner-a', project: 'project-a', source: null });

    expect((await determineMergeStrategy(db, EXTRACTED, SCOPE_A)).shouldMerge).toBe(false);

    insertProcedure('same-scope', { owner: 'owner-a', project: 'project-a' });
    const result = await determineMergeStrategy(db, EXTRACTED, SCOPE_A);
    expect(result).toMatchObject({ shouldMerge: true, existingMemoryId: 'same-scope' });
  });

  it('이름이 부분만 맞는 후보(LIKE)도 같은 범위에서만 고른다', async () => {
    const partial = { ...EXTRACTED, workflow_name: '배포', skill_name: 'rec' };
    insertProcedure('other-owner', { owner: 'owner-b', project: 'project-a' });
    insertProcedure('other-project', { owner: 'owner-a', project: 'project-b' });

    expect((await determineMergeStrategy(db, partial, SCOPE_A)).shouldMerge).toBe(false);

    insertProcedure('same-scope', { owner: 'owner-a', project: 'project-a' });
    expect(await determineMergeStrategy(db, partial, SCOPE_A)).toMatchObject({ shouldMerge: true, existingMemoryId: 'same-scope' });
  });

  it('사건 처리는 범위 밖 절차 행을 고치지 않고 사건의 범위로 새 행을 만든다', async () => {
    const outside = ['other-owner', 'other-project', 'deleted', 'saved-by-remember'];
    insertProcedure('other-owner', { owner: 'owner-b', project: 'project-a' });
    insertProcedure('other-project', { owner: 'owner-a', project: 'project-b' });
    insertProcedure('deleted', { owner: 'owner-a', project: 'project-a', deleted: true });
    insertProcedure('saved-by-remember', { owner: 'owner-a', project: 'project-a', source: null });

    await recorder().record(failureEvent({ owner_id: 'owner-a', project_id: 'project-a' }));

    for (const id of outside) {
      expect(contentOf(id)).toBe(`${id} 본문`);
      expect(notesOf(id)).toBeNull();
    }
    const created = db.prepare(`SELECT owner_id, project_id, source FROM memory_item
      WHERE type = 'procedural' AND id NOT IN (${outside.map(() => '?').join(',')})`).all(...outside);
    expect(created.length).toBeGreaterThan(0);
    for (const row of created) expect(row).toEqual({ owner_id: 'owner-a', project_id: 'project-a', source: 'reflexion' });
  });

  it('같은 범위의 reflexion 행에는 지금처럼 합친다', async () => {
    insertProcedure('same-scope', { owner: 'owner-a', project: 'project-a' });

    await recorder().record(failureEvent({ owner_id: 'owner-a', project_id: 'project-a' }));

    expect(notesOf('same-scope')).toContain('boom');
    // 자동 병합(convert)도 같은 범위 행에 합쳐 새 절차 행을 만들지 않는다
    expect(contentOf('same-scope')).not.toBe('same-scope 본문');
  });

  it('범위가 없는 사건은 기존 행에 합치지 않는다', async () => {
    insertProcedure('unscoped', { owner: null, project: null });

    await recorder().record(failureEvent(undefined));

    expect(contentOf('unscoped')).toBe('unscoped 본문');
    expect(notesOf('unscoped')).toBeNull();
  });

  describe('remember 갱신', () => {
    const ctx = (owner: string): ToolContext => ({
      db,
      boundAgentId: owner,
      agentId: owner,
      services: {},
    } as unknown as ToolContext);

    it('remember 가 이어 붙이는 이전 reflection_notes 는 같은 owner 의 행에서만 읽는다', async () => {
      const tool = new RememberTool();
      const note = (lesson: string) => JSON.stringify({ failure_type: 'tool_error', failure_description: 'd', timestamp: '2026-12-12T00:00:00.000Z', lessons_learned: lesson });
      await tool.handle({ type: 'procedural', content: 'A 절차', task_goal: '공통 작업', workflow_name: 'wf-a', skill_name: 'sk-a', reflection_notes: note('A노트') } as never, ctx('owner-a'));
      const b = await tool.handle({ type: 'procedural', content: 'B 절차', task_goal: '공통 작업', workflow_name: 'wf-b', skill_name: 'sk-b', reflection_notes: note('B노트') } as never, ctx('owner-b'));
      const bId = JSON.parse(b.content[0].text).memory_id as string;

      const row = db.prepare('SELECT owner_id, reflection_notes FROM memory_item WHERE id = ?').get(bId) as { owner_id: string; reflection_notes: string };
      expect(row.owner_id).toBe('owner-b');
      expect(row.reflection_notes).toContain('B노트');
      expect(row.reflection_notes).not.toContain('A노트');
    });

    it('remember 는 다른 project 나 삭제된 절차 기억의 reflection_notes 를 이어 붙이지 않는다', async () => {
      const tool = new RememberTool();
      const note = (lesson: string) => JSON.stringify({ failure_type: 'tool_error', failure_description: 'd', timestamp: '2026-12-12T00:00:00.000Z', lessons_learned: lesson });
      const insert = db.prepare(`INSERT INTO memory_item (id, type, content, task_goal, owner_id, project_id, is_deleted, reflection_notes)
        VALUES (?, 'procedural', 'x', '공통 작업', 'owner-a', ?, ?, ?)`);
      insert.run('elsewhere', 'project-q', 0, note('다른project노트'));
      insert.run('removed', 'project-p', 1, note('삭제노트'));

      const saved = await tool.handle({ type: 'procedural', content: '절차', task_goal: '공통 작업', project_id: 'project-p', reflection_notes: note('새노트') } as never, ctx('owner-a'));
      const id = JSON.parse(saved.content[0].text).memory_id as string;

      expect(notesOf(id)).toContain('새노트');
      expect(notesOf(id)).not.toContain('다른project노트');
      expect(notesOf(id)).not.toContain('삭제노트');
    });

    it('memory_id 로 고칠 때 이전 reflection_notes 는 고칠 행의 project 에서 읽는다', async () => {
      const tool = new RememberTool();
      const note = (lesson: string) => JSON.stringify({ failure_type: 'tool_error', failure_description: 'd', timestamp: '2026-12-12T00:00:00.000Z', lessons_learned: lesson });
      const first = await tool.handle({ type: 'procedural', content: '절차', task_goal: '공통 작업', project_id: 'project-p', reflection_notes: note('첫노트') } as never, ctx('owner-a'));
      const id = JSON.parse(first.content[0].text).memory_id as string;

      await tool.handle({ type: 'procedural', memory_id: id, update_mode: 'replace', content: '절차 2', task_goal: '공통 작업', reflection_notes: note('둘째노트') } as never, ctx('owner-a'));

      const row = db.prepare('SELECT project_id, reflection_notes FROM memory_item WHERE id = ?').get(id) as { project_id: string; reflection_notes: string };
      expect(row.project_id).toBe('project-p');
      expect(row.reflection_notes).toContain('첫노트');
      expect(row.reflection_notes).toContain('둘째노트');
    });
  });
});
