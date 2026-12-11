/**
 * wipe_memory 와 에이전트 승격 후보.
 * 지운 기억과 범위(종류, owner, project, process)가 같고 정규화한 본문이 같은 후보는 본문이 비고, pending 이면 닫힌다.
 * 범위가 다른 후보와 다른 기억이 된 approved 후보는 그대로다. 같은 세션을 다시 요약해도 지운 글로 pending 후보가 생기지 않는다.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WipeMemoryTool } from '../wipe-memory-tool.js';
import type { ToolContext } from '../../../../tools/types.js';
import { applySchema } from '../../../../infrastructure/database/sqlite/apply-schema.js';
import { configureSqliteSession } from '../../../../infrastructure/database/sqlite/init-sqlite-session.js';
import { SqliteAgentIntegrationRepository } from '../../../../infrastructure/database/repositories/sqlite-agent-integration-repository.js';
import { AgentMemoryPromotionService } from '../../../agent-integration/services/agent-memory-promotion-service.js';

const MARK = 'ZQXPROMOTIONCOPY5521';
const NOW = new Date().toISOString();

describe('WipeMemoryTool and agent promotion candidates', () => {
  let dir: string;
  let path: string;
  let db: Database.Database;
  let context: ToolContext;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'wipe-promotion-'));
    path = join(dir, 'memory.db');
    db = new Database(path);
    await configureSqliteSession(db);
    applySchema(db);
    context = { db, services: {} as any, agentId: 'admin-agent' };
  });

  afterEach(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function memory(id: string, content: string, owner: string | null, type = 'semantic', project: string | null = null) {
    db.prepare(`INSERT INTO memory_item (id, type, content, owner_id, project_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, type, content, owner, project, NOW);
  }

  function session(id: string, owner: string | null, summaryId: string, project: string | null = null, processId: string | null = null) {
    db.prepare(
      `INSERT INTO agent_session (id, adapter_name, adapter_version, contract_version, owner_id, project_id, process_id, status, started_at, last_event_at, summary_memory_id)
       VALUES (?, 'test', '1', 1, ?, ?, ?, 'COMPLETED', ?, ?, ?)`,
    ).run(id, owner, project, processId, NOW, NOW, summaryId);
  }

  function candidate(
    id: string, sessionId: string, summaryId: string, content: string, status: string,
    memoryId: string | null = null, targetType: 'semantic' | 'procedural' = 'semantic',
  ) {
    db.prepare(
      `INSERT INTO agent_memory_promotion_candidate
         (id, fingerprint, session_id, summary_memory_id, target_type, category, content, confidence,
          evidence_observation_ids_json, status, memory_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'decision', ?, 0.9, '[]', ?, ?, ?, ?)`,
    ).run(id, `fp-${id}`, sessionId, summaryId, targetType, content, status, memoryId, NOW, NOW);
  }

  function candidates() {
    return db.prepare('SELECT id, content, status FROM agent_memory_promotion_candidate ORDER BY id').all();
  }

  it('blanks same-scope candidates whose text equals the wiped memory, even when they do not point at it', async () => {
    memory('summary-o1', 'summary o1', 'o1', 'episodic');
    memory('summary-o2', 'summary o2', 'o2', 'episodic');
    memory('summary-p2', 'summary p2', 'o1', 'episodic', 'p2');
    memory('wiped', 'Run the wipe tests on a file DB', 'o1');
    session('s-o1', 'o1', 'summary-o1');
    session('s-o2', 'o2', 'summary-o2');
    session('s-p2', 'o1', 'summary-p2', 'p2');
    session('s-process2', 'o1', 'summary-o1', null, 'process-2');
    candidate('c-same-scope', 's-o1', 'summary-o1', '  run the wipe TESTS   on a file db ', 'pending');
    candidate('c-same-scope-rejected', 's-o1', 'summary-o1', 'Run the wipe tests on a file DB', 'rejected');
    candidate('c-other-owner', 's-o2', 'summary-o2', 'Run the wipe tests on a file DB', 'pending');
    candidate('c-other-project', 's-p2', 'summary-p2', 'Run the wipe tests on a file DB', 'pending');
    candidate('c-other-process', 's-process2', 'summary-o1', 'Run the wipe tests on a file DB', 'pending');
    candidate('c-other-text', 's-o1', 'summary-o1', 'Keep the audit rows', 'pending');
    candidate('c-other-type', 's-o1', 'summary-o1', 'Run the wipe tests on a file DB', 'pending', null, 'procedural');

    await new WipeMemoryTool().handle({ id: 'wiped', zero_fill: false }, context);

    expect(candidates()).toEqual([
      { id: 'c-other-owner', content: 'Run the wipe tests on a file DB', status: 'pending' },
      { id: 'c-other-process', content: 'Run the wipe tests on a file DB', status: 'pending' },
      { id: 'c-other-project', content: 'Run the wipe tests on a file DB', status: 'pending' },
      { id: 'c-other-text', content: 'Keep the audit rows', status: 'pending' },
      { id: 'c-other-type', content: 'Run the wipe tests on a file DB', status: 'pending' },
      { id: 'c-same-scope', content: '', status: 'rejected' },
      { id: 'c-same-scope-rejected', content: '', status: 'rejected' },
    ]);
  });

  it('blanks a same-scope candidate that holds the NFD form of the wiped NFC memory text (#2026)', async () => {
    memory('summary-o1', 'summary o1', 'o1', 'episodic');
    memory('wiped', '재시도는 지수 백오프 café', 'o1');
    session('s-o1', 'o1', 'summary-o1');
    candidate('c-nfd', 's-o1', 'summary-o1', '재시도는 지수 백오프 café'.normalize('NFD'), 'pending');

    await new WipeMemoryTool().handle({ id: 'wiped', zero_fill: false }, context);

    expect(candidates()).toEqual([{ id: 'c-nfd', content: '', status: 'rejected' }]);
  });

  it('blanks a pending candidate that holds the text the memory had when it was approved', async () => {
    memory('summary-o1', 'summary o1', 'o1', 'episodic');
    memory('wiped', 'Run the wipe tests on a file DB', 'o1');
    session('s-o1', 'o1', 'summary-o1');
    candidate('c-approved', 's-o1', 'summary-o1', 'Run the wipe tests on a file DB', 'approved', 'wiped');
    candidate('c-duplicate', 's-o1', 'summary-o1', 'Run the wipe tests on a file DB', 'pending');
    db.prepare(`UPDATE memory_item SET content = 'Run the wipe tests on a temporary file DB' WHERE id = 'wiped'`).run();

    await new WipeMemoryTool().handle({ id: 'wiped', zero_fill: false }, context);

    expect(candidates()).toEqual([
      { id: 'c-approved', content: '', status: 'approved' },
      { id: 'c-duplicate', content: '', status: 'rejected' },
    ]);
  });

  it('keeps an approved candidate that became another memory with the same text, and that memory', async () => {
    memory('summary-o1', 'summary o1', 'o1', 'episodic');
    memory('wiped', 'Run the wipe tests on a file DB', 'o1');
    memory('kept', 'Run the wipe tests on a file DB', 'o1');
    session('s-o1', 'o1', 'summary-o1');
    candidate('c-approved-kept', 's-o1', 'summary-o1', 'Run the wipe tests on a file DB', 'approved', 'kept');

    await new WipeMemoryTool().handle({ id: 'wiped', zero_fill: false }, context);

    expect(candidates()).toEqual([{ id: 'c-approved-kept', content: 'Run the wipe tests on a file DB', status: 'approved' }]);
    expect(db.prepare('SELECT id FROM memory_item WHERE id = ?').get('kept')).toEqual({ id: 'kept' });
  });

  it('does not make a pending candidate with the wiped text when the session is summarized again', async () => {
    memory('summary-o1', 'summary o1', 'o1', 'episodic');
    session('s-o1', 'o1', 'summary-o1');
    const payload = JSON.stringify({ decision: 'Run the wipe tests on a file DB' });
    db.prepare(
      `INSERT INTO agent_observation (id, adapter_name, event_id, session_id, event_type, sequence_no, payload_json, payload_sha256, status, occurred_at, received_at)
       VALUES ('obs-1', 'test', 'ev-1', 's-o1', 'TOOL_RESULT', 1, ?, ?, 'ACCEPTED', ?, ?)`,
    ).run(payload, createHash('sha256').update(payload).digest('hex'), NOW, NOW);
    const service = new AgentMemoryPromotionService(new SqliteAgentIntegrationRepository(db));
    expect(service.extractCandidates('s-o1')).toEqual({ created: 1, existing: 0 });
    const [created] = service.listCandidates({ sessionId: 's-o1' });
    const approved = service.approveCandidate(created!.id);

    await new WipeMemoryTool().handle({ id: approved.memoryId!, zero_fill: false }, context);

    expect(service.extractCandidates('s-o1')).toEqual({ created: 0, existing: 1 });
    expect(service.listCandidates({ status: 'pending' })).toEqual([]);
  });

  it('leaves no bytes of the candidate copies in the database file and WAL after zero_fill', async () => {
    memory('summary-o1', 'summary o1', 'o1', 'episodic');
    memory('wiped', `${MARK} decision`, 'o1');
    session('s-o1', 'o1', 'summary-o1');
    candidate('c-linked', 's-o1', 'summary-o1', `${MARK} decision`, 'approved', 'wiped');
    candidate('c-same-text', 's-o1', 'summary-o1', `${MARK.toLowerCase()}  decision`, 'pending');

    const result = await new WipeMemoryTool().handle({ id: 'wiped', zero_fill: true }, context);

    expect(JSON.parse(result.content[0].text).wal_checkpoint).toBe('complete');
    let found = 0;
    for (const file of [path, `${path}-wal`]) {
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      for (const needle of [MARK, MARK.toLowerCase()]) {
        for (let i = bytes.indexOf(needle); i !== -1; i = bytes.indexOf(needle, i + 1)) found++;
      }
    }
    expect(found).toBe(0);
  });
});
