import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentIntegrationSchemaMigration } from '../../../infrastructure/database/sqlite/migration/migrations/035-agent-integration-schema.js';
import { AgentMemoryPromotionSchemaMigration } from '../../../infrastructure/database/sqlite/migration/migrations/036-agent-memory-promotion-schema.js';
import { SqliteAgentIntegrationRepository } from '../../../infrastructure/database/repositories/sqlite-agent-integration-repository.js';
import { softDeleteMemoryItem, undeleteMemoryItem } from '../../forgetting/repositories/memory-delete-transitions.js';
import { setupTestDatabase } from '../../../test/helpers/test-database.js';
import { MEMORY_ID_PATTERN } from '../../../shared/validation/memory-id.js';
import type { PersistedAgentEventInput } from '../types.js';
import {
  AgentMemoryPromotionService,
  type AgentMemoryPromotionTelemetryEvent,
} from './agent-memory-promotion-service.js';
import { AgentSessionSummaryService } from './agent-session-summary-service.js';

const startEvent: PersistedAgentEventInput = {
  contractVersion: 1,
  eventId: 'evt-start',
  eventType: 'SESSION_START',
  occurredAt: '2026-06-07T00:00:00.000Z',
  adapterName: 'codex',
  adapterVersion: '1.0.0',
  sessionId: 'session-465',
  sequenceNo: 0,
  scope: { ownerId: 'owner-1', projectId: 'project-1', processId: 'issue-465' },
  payloadJson: '{"client_version":"1.0.0"}',
  payloadSha256: 'a'.repeat(64),
  redactionMetadataJson: '{}',
  captureStatus: 'ACCEPTED',
};

describe('AgentMemoryPromotionService', () => {
  let db: Database.Database;
  let repository: SqliteAgentIntegrationRepository;
  let telemetry: AgentMemoryPromotionTelemetryEvent[];
  let service: AgentMemoryPromotionService;

  beforeEach(async () => {
    db = await setupTestDatabase();
    db.pragma('foreign_keys = ON');
    await new AgentIntegrationSchemaMigration().up(db);
    await new AgentMemoryPromotionSchemaMigration().up(db);
    repository = new SqliteAgentIntegrationRepository(db);
    telemetry = [];
    service = new AgentMemoryPromotionService(repository, {
      now: () => new Date('2026-06-07T00:01:00.000Z'),
      recordTelemetry: event => telemetry.push(event),
    });
    repository.createSession(startEvent, '2026-06-07T00:00:00.100Z');
    repository.createObservation({
      ...startEvent,
      id: 'observation-start',
      lateArrival: false,
      receivedAt: '2026-06-07T00:00:00.100Z',
      expiresAt: null,
    });
  });

  afterEach(() => db.close());

  function addObservation(
    id: string,
    payload: Record<string, unknown>,
    sequenceNo: number,
  ): void {
    repository.createObservation({
      ...startEvent,
      id,
      eventId: `evt-${id}`,
      eventType: 'TOOL_RESULT',
      sequenceNo,
      toolName: 'exec_command',
      outcome: 'success',
      payloadJson: JSON.stringify(payload),
      payloadSha256: id.padEnd(64, '0').slice(0, 64),
      lateArrival: false,
      receivedAt: `2026-06-07T00:00:0${sequenceNo}.100Z`,
      expiresAt: null,
    });
  }

  function finishAndSummarize(): string {
    repository.updateSession(
      startEvent.sessionId,
      { status: 'COMPLETED', endedAt: '2026-06-07T00:00:10.000Z' },
      '2026-06-07T00:00:10.000Z',
    );
    return new AgentSessionSummaryService(repository, {
      now: () => new Date('2026-06-07T00:00:11.000Z'),
    }).summarize(startEvent.sessionId).memoryId!;
  }

  it('extracts review-only decision, error-resolution, and procedure candidates with confidence', () => {
    addObservation('observation-decision', {
      decision: 'Use bounded exponential retry for transient API failures.',
    }, 1);
    addObservation('observation-resolution', {
      error: 'SQLite busy errors during concurrent writes',
      resolution: 'Set a bounded busy timeout and retry only SQLITE_BUSY.',
    }, 2);
    addObservation('observation-procedure', {
      procedure: 'Release verification',
      steps: ['Run targeted tests', 'Run lint and type-check', 'Inspect security scan'],
    }, 3);
    const summaryMemoryId = finishAndSummarize();

    const result = service.extractCandidates(startEvent.sessionId);
    const candidates = service.listCandidates({ sessionId: startEvent.sessionId });

    expect(result).toEqual({ created: 3, existing: 0 });
    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        category: 'decision',
        targetType: 'semantic',
        status: 'pending',
        confidence: 0.85,
        summaryMemoryId,
      }),
      expect.objectContaining({
        category: 'error_resolution',
        targetType: 'semantic',
        status: 'pending',
        confidence: 0.9,
      }),
      expect.objectContaining({
        category: 'procedure',
        targetType: 'procedural',
        status: 'pending',
        confidence: 0.9,
      }),
    ]));
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_item').get()).toEqual({ count: 1 });
    expect(telemetry).toContainEqual(expect.objectContaining({
      action: 'extracted',
      candidateCount: 3,
    }));
  });

  it('is idempotent for the same evidence and suggests merging exact scoped duplicates', () => {
    addObservation('observation-decision', {
      decision: 'Use bounded exponential retry for transient API failures.',
    }, 1);
    finishAndSummarize();
    db.prepare(`
      INSERT INTO memory_item (
        id, type, content, privacy_scope, owner_id, project_id, process_id, created_at
      ) VALUES (?, 'semantic', ?, 'private', 'owner-1', 'project-1', 'issue-465', ?)
    `).run(
      'existing-semantic',
      'Use bounded exponential retry for transient API failures.',
      '2026-06-06T00:00:00.000Z',
    );

    expect(service.extractCandidates(startEvent.sessionId)).toEqual({ created: 1, existing: 0 });
    expect(service.extractCandidates(startEvent.sessionId)).toEqual({ created: 0, existing: 1 });
    expect(service.listCandidates({ sessionId: startEvent.sessionId })).toEqual([
      expect.objectContaining({ mergeTargetMemoryId: 'existing-semantic' }),
    ]);
  });

  it('stores NFD evidence as NFC and matches it to the NFC form of an existing memory', () => {
    const text = '재시도는 지수 백오프로 제한한다 café';
    addObservation('observation-decision', { decision: text.normalize('NFD') }, 1);
    finishAndSummarize();
    db.prepare(`
      INSERT INTO memory_item (
        id, type, content, privacy_scope, owner_id, project_id, process_id, created_at
      ) VALUES (?, 'semantic', ?, 'private', 'owner-1', 'project-1', 'issue-465', ?)
    `).run('existing-semantic', text, '2026-06-06T00:00:00.000Z');

    service.extractCandidates(startEvent.sessionId);
    const [candidate] = service.listCandidates({ sessionId: startEvent.sessionId });
    expect(candidate).toEqual(expect.objectContaining({ content: text, mergeTargetMemoryId: 'existing-semantic' }));
  });

  it('aggregates the NFC and NFD forms of the same evidence into one candidate', () => {
    const text = '재시도는 지수 백오프로 제한한다 café';
    addObservation('observation-nfc', { decision: text }, 1);
    addObservation('observation-nfd', { decision: text.normalize('NFD') }, 2);
    finishAndSummarize();

    expect(service.extractCandidates(startEvent.sessionId)).toEqual({ created: 1, existing: 0 });
  });

  it('aggregates repeated evidence into one candidate with all source observations', () => {
    addObservation('observation-decision-1', {
      decision: 'Use bounded exponential retry for transient API failures.',
    }, 1);
    addObservation('observation-decision-2', {
      decision: 'Use bounded exponential retry for transient API failures.',
    }, 2);
    finishAndSummarize();

    expect(service.extractCandidates(startEvent.sessionId)).toEqual({ created: 1, existing: 0 });
    expect(service.listCandidates({ sessionId: startEvent.sessionId })).toEqual([
      expect.objectContaining({
        category: 'decision',
        confidence: 0.9,
        evidenceObservationIds: [
          'observation-decision-1',
          'observation-decision-2',
        ],
      }),
    ]);
  });

  it('reuses an approved merge target instead of creating a duplicate memory', () => {
    addObservation('observation-decision', {
      decision: 'Use bounded exponential retry for transient API failures.',
    }, 1);
    const summaryMemoryId = finishAndSummarize();
    db.prepare(`
      INSERT INTO memory_item (
        id, type, content, privacy_scope, owner_id, project_id, process_id, created_at
      ) VALUES (?, 'semantic', ?, 'private', 'owner-1', 'project-1', 'issue-465', ?)
    `).run(
      'existing-semantic',
      'Use bounded exponential retry for transient API failures.',
      '2026-06-06T00:00:00.000Z',
    );
    service.extractCandidates(startEvent.sessionId);
    const candidate = service.listCandidates({ sessionId: startEvent.sessionId })[0]!;

    const approved = service.approveCandidate(candidate.id);

    expect(approved).toEqual(expect.objectContaining({
      status: 'approved',
      memoryId: 'existing-semantic',
      mergeTargetMemoryId: 'existing-semantic',
    }));
    expect(db.prepare(`
      SELECT COUNT(*) AS count FROM memory_item WHERE type = 'semantic'
    `).get()).toEqual({ count: 1 });
    expect(db.prepare(`
      SELECT source_id, target_id, relation_type
      FROM memory_link WHERE source_id = ?
    `).get('existing-semantic')).toEqual({
      source_id: 'existing-semantic',
      target_id: summaryMemoryId,
      relation_type: 'derived_from',
    });
    expect(repository.listProvenance({ memoryId: 'existing-semantic' })).toEqual([
      expect.objectContaining({
        observationId: 'observation-decision',
        derivationType: 'promotion',
      }),
    ]);
  });

  describe('merge target that is no longer current', () => {
    const decision = 'Use bounded exponential retry for transient API failures.';

    function insertMemory(id: string, content = decision): void {
      db.prepare(`
        INSERT INTO memory_item (
          id, type, content, privacy_scope, owner_id, project_id, process_id, created_at
        ) VALUES (?, 'semantic', ?, 'private', 'owner-1', 'project-1', 'issue-465', ?)
      `).run(id, content, '2026-06-06T00:00:00.000Z');
    }

    function forget(id: string): void {
      expect(softDeleteMemoryItem(db, id, { reason: 'test', policy: 'manual' })).toBe(true);
    }

    function supersede(oldId: string, newId: string): void {
      insertMemory(newId, 'Use a fixed retry delay.');
      db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(newId, oldId);
    }

    function row(id: string): unknown {
      return db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);
    }

    function extract() {
      addObservation('observation-decision', { decision }, 1);
      finishAndSummarize();
      service.extractCandidates(startEvent.sessionId);
      return service.listCandidates({ sessionId: startEvent.sessionId })[0]!;
    }

    function expectNewMemory(candidateId: string, staleId: string): void {
      const staleBefore = row(staleId);

      const approved = service.approveCandidate(candidateId);

      expect(approved.status).toBe('approved');
      expect(approved.memoryId).toMatch(new RegExp(MEMORY_ID_PATTERN, 'v'));
      expect(approved.memoryId).not.toBe(staleId);
      expect(approved.mergeTargetMemoryId).toBeNull();
      expect(row(approved.memoryId!)).toEqual(expect.objectContaining({ content: decision, is_deleted: 0 }));
      expect(row(staleId)).toEqual(staleBefore);
      expect(repository.listProvenance({ memoryId: approved.memoryId! })).toHaveLength(1);
      expect(repository.listProvenance({ memoryId: staleId })).toEqual([]);
      expect(db.prepare('SELECT source_id FROM memory_link').all()).toEqual([{ source_id: approved.memoryId }]);
      expect(service.approveCandidate(candidateId)).toEqual(approved);
    }

    it.each([
      ['deleted', (): void => forget('stale')],
      ['superseded', (): void => supersede('stale', 'successor')],
    ])('does not suggest a memory %s before extraction', (_label, retire) => {
      insertMemory('stale');
      retire();

      const candidate = extract();

      expect(candidate.mergeTargetMemoryId).toBeNull();
      expectNewMemory(candidate.id, 'stale');
    });

    it.each([
      ['deleted', (): void => forget('stale')],
      ['superseded', (): void => supersede('stale', 'successor')],
    ])('creates a new memory when the target is %s after extraction', (_label, retire) => {
      insertMemory('stale');
      const candidate = extract();
      expect(candidate.mergeTargetMemoryId).toBe('stale');
      retire();

      expectNewMemory(candidate.id, 'stale');
    });

    it('suggests the live memory when a deleted one has the same content', () => {
      insertMemory('stale');
      forget('stale');
      insertMemory('live');

      expect(extract().mergeTargetMemoryId).toBe('live');
    });

    function liveIds(): unknown[] {
      return db.prepare(`
        SELECT id FROM memory_item
        WHERE content = ? AND is_deleted = 0 AND superseded_by IS NULL
      `).pluck().all(decision);
    }

    function expectMergedInto(candidateId: string, liveId: string): void {
      const approved = service.approveCandidate(candidateId);

      expect(approved).toEqual(expect.objectContaining({ memoryId: liveId, mergeTargetMemoryId: liveId }));
      expect(liveIds()).toEqual([liveId]);
      expect(repository.listProvenance({ memoryId: liveId })).not.toEqual([]);
    }

    it.each([
      ['deleted and saved again', (): void => {
        forget('stale');
        insertMemory('again');
      }],
      ['superseded by the same content', (): void => {
        insertMemory('again');
        db.prepare("UPDATE memory_item SET superseded_by = 'again' WHERE id = 'stale'").run();
      }],
    ])('merges into the live memory when the target is %s after extraction', (_label, replace) => {
      insertMemory('stale');
      const candidate = extract();
      replace();

      expectMergedInto(candidate.id, 'again');
    });

    it('merges into a memory saved after extraction found no target', () => {
      const candidate = extract();
      expect(candidate.mergeTargetMemoryId).toBeNull();
      insertMemory('later');

      expectMergedInto(candidate.id, 'later');
    });

    it('creates one memory when two sessions lose the same target', () => {
      insertMemory('stale');
      const first = extract();
      const second = extractInSecondSession();
      expect([first.mergeTargetMemoryId, second.mergeTargetMemoryId]).toEqual(['stale', 'stale']);
      forget('stale');

      const created = service.approveCandidate(first.id).memoryId!;

      expectMergedInto(second.id, created);
    });

    it('creates a new memory when the target content changes after extraction', () => {
      insertMemory('stale');
      const candidate = extract();
      db.prepare("UPDATE memory_item SET content = 'Use a fixed retry delay.' WHERE id = 'stale'").run();

      expectNewMemory(candidate.id, 'stale');
    });

    it('keeps the suggested target when another memory with the same content comes back', () => {
      insertMemory('earlier');
      forget('earlier');
      insertMemory('suggested');
      const candidate = extract();
      expect(candidate.mergeTargetMemoryId).toBe('suggested');
      undeleteMemoryItem(db, 'earlier', { actor: null });

      expect(service.approveCandidate(candidate.id).memoryId).toBe('suggested');
    });

    it.each(['owner_id', 'project_id', 'process_id'])(
      'does not merge into the same content saved under another %s after extraction',
      column => {
        const candidate = extract();
        insertMemory('elsewhere');
        db.prepare(`UPDATE memory_item SET ${column} = 'other' WHERE id = 'elsewhere'`).run();

        expectNewMemory(candidate.id, 'elsewhere');
      },
    );

    function extractInSecondSession() {
      const second = { ...startEvent, sessionId: 'session-second', eventId: 'evt-second-start' };
      repository.createSession(second, '2026-06-07T00:00:00.100Z');
      repository.createObservation({
        ...second,
        id: 'observation-second',
        eventId: 'evt-second-decision',
        eventType: 'TOOL_RESULT',
        sequenceNo: 1,
        toolName: 'exec_command',
        outcome: 'success',
        payloadJson: JSON.stringify({ decision }),
        payloadSha256: 'b'.repeat(64),
        lateArrival: false,
        receivedAt: '2026-06-07T00:00:01.100Z',
        expiresAt: null,
      });
      repository.updateSession(
        second.sessionId,
        { status: 'COMPLETED', endedAt: '2026-06-07T00:00:10.000Z' },
        '2026-06-07T00:00:10.000Z',
      );
      new AgentSessionSummaryService(repository).summarize(second.sessionId);
      service.extractCandidates(second.sessionId);
      return service.listCandidates({ sessionId: second.sessionId })[0]!;
    }

    it('merges into a superseded memory again once its successor is deleted', () => {
      insertMemory('revived');
      supersede('revived', 'successor');
      forget('successor');

      const candidate = extract();

      expect(candidate.mergeTargetMemoryId).toBe('revived');
      expect(service.approveCandidate(candidate.id).memoryId).toBe('revived');
    });
  });

  describe('merge target status and same-content selection', () => {
    const decision = 'Use bounded exponential retry for transient API failures.';
    const earlier = '2026-06-06T00:00:00.000Z';
    const later = '2026-06-06T00:00:05.000Z';

    function insertMemory(id: string, createdAt = earlier): void {
      db.prepare(`
        INSERT INTO memory_item (
          id, type, content, privacy_scope, owner_id, project_id, process_id, created_at
        ) VALUES (?, 'semantic', ?, 'private', 'owner-1', 'project-1', 'issue-465', ?)
      `).run(id, decision, createdAt);
    }

    function forget(id: string): void {
      expect(softDeleteMemoryItem(db, id, { reason: 'test', policy: 'manual' })).toBe(true);
    }

    function supersede(oldId: string, newId: string): void {
      insertMemory(newId);
      db.prepare("UPDATE memory_item SET content = 'Use a fixed retry delay.' WHERE id = ?").run(newId);
      db.prepare('UPDATE memory_item SET superseded_by = ? WHERE id = ?').run(newId, oldId);
    }

    function extract() {
      addObservation('observation-decision', { decision }, 1);
      finishAndSummarize();
      service.extractCandidates(startEvent.sessionId);
      return listed();
    }

    function listed() {
      return service.listCandidates({ sessionId: startEvent.sessionId })[0]!;
    }

    it('reports no status when there is no merge target', () => {
      expect(extract().mergeTargetStatus).toBeNull();
    });

    it.each([
      ['current', (): void => {}],
      ['deleted', (): void => forget('target')],
      ['superseded', (): void => supersede('target', 'successor')],
      ['deleted', (): void => {
        supersede('target', 'successor');
        forget('target');
      }],
      ['current', (): void => {
        supersede('target', 'successor');
        forget('successor');
      }],
    ])('lists the merge target as %s', (status, change) => {
      insertMemory('target');
      extract();
      change();

      expect(listed()).toEqual(expect.objectContaining({
        mergeTargetMemoryId: 'target',
        mergeTargetStatus: status,
      }));
    });

    it('reports no target once the target row is removed', () => {
      insertMemory('target');
      extract();
      db.prepare("DELETE FROM memory_item WHERE id = 'target'").run();

      expect(listed()).toEqual(expect.objectContaining({ mergeTargetMemoryId: null, mergeTargetStatus: null }));
    });

    it('reports the status of the target a rejected candidate still points at', () => {
      insertMemory('target');
      const candidate = extract();
      forget('target');

      expect(service.rejectCandidate(candidate.id, 'stale').mergeTargetStatus).toBe('deleted');
    });

    it.each([
      ['the latest created_at', ['old', earlier], ['new', later], 'new'],
      ['the smaller id on equal created_at', ['b-memory', earlier], ['a-memory', earlier], 'a-memory'],
    ] as const)('picks %s among current memories with the same content', (_label, first, second, winner) => {
      insertMemory(...first);
      insertMemory(...second);

      const candidate = extract();

      expect(candidate.mergeTargetMemoryId).toBe(winner);
      expect(service.approveCandidate(candidate.id).memoryId).toBe(winner);
    });

    it('picks by the same order at approval when the suggested target is gone', () => {
      insertMemory('suggested');
      const candidate = extract();
      forget('suggested');
      insertMemory('old', earlier);
      insertMemory('new', later);

      expect(service.approveCandidate(candidate.id)).toEqual(expect.objectContaining({
        memoryId: 'new',
        mergeTargetStatus: 'current',
      }));
    });

    it('keeps the suggested target over a newer memory with the same content', () => {
      insertMemory('suggested');
      const candidate = extract();
      insertMemory('newer', later);

      expect(service.approveCandidate(candidate.id).memoryId).toBe('suggested');
    });
  });

  describe('same-content lookup shared with remember', () => {
    const decision = 'Use bounded exponential retry for transient API failures.';
    const earlier = '2026-06-06T00:00:00.000Z';
    const later = '2026-06-06T00:00:05.000Z';

    function insertMemory(id: string, privacyScope: string, createdAt = earlier): void {
      db.prepare(`
        INSERT INTO memory_item (
          id, type, content, privacy_scope, owner_id, project_id, process_id, created_at
        ) VALUES (?, 'semantic', ?, ?, 'owner-1', 'project-1', 'issue-465', ?)
      `).run(id, decision, privacyScope, createdAt);
    }

    function extract() {
      addObservation('observation-decision', { decision }, 1);
      finishAndSummarize();
      service.extractCandidates(startEvent.sessionId);
      return service.listCandidates({ sessionId: startEvent.sessionId })[0]!;
    }

    function expectUntouched(id: string, before: unknown): void {
      expect(db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id)).toEqual(before);
      expect(db.prepare('SELECT source_id FROM memory_link WHERE source_id = ?').all(id)).toEqual([]);
      expect(repository.listProvenance({ memoryId: id })).toEqual([]);
    }

    const row = (id: string): unknown => db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);

    it.each(['team', 'public'])('creates a new memory when nothing meets the criterion (%#)', (scope) => {
      insertMemory('other', scope);
      const before = row('other');

      const candidate = extract();
      const approved = service.approveCandidate(candidate.id);

      expect(candidate.mergeTargetMemoryId).toBeNull();
      expect(approved.mergeTargetMemoryId).toBeNull();
      expect(approved.memoryId).not.toBe('other');
      expectUntouched('other', before);
    });

    it.each(['team', 'public'])('picks the match that meets the criterion over a newer one (%#)', (scope) => {
      insertMemory('same', 'private', earlier);
      insertMemory('other', scope, later);
      const before = row('other');

      const candidate = extract();

      expect(candidate.mergeTargetMemoryId).toBe('same');
      expect(service.approveCandidate(candidate.id).memoryId).toBe('same');
      expectUntouched('other', before);
    });

    it('merges into a match that meets the criterion', () => {
      insertMemory('same', 'private');

      const candidate = extract();

      expect(candidate.mergeTargetMemoryId).toBe('same');
      expect(service.approveCandidate(candidate.id).memoryId).toBe('same');
    });

    it.each(['team', 'public'])('applies the same criterion to the suggested target (%#)', (scope) => {
      insertMemory('suggested', 'private');
      const candidate = extract();
      db.prepare('UPDATE memory_item SET privacy_scope = ? WHERE id = ?').run(scope, 'suggested');
      const before = row('suggested');

      const approved = service.approveCandidate(candidate.id);

      expect(approved.memoryId).not.toBe('suggested');
      expect(approved.mergeTargetMemoryId).toBeNull();
      expectUntouched('suggested', before);
    });
  });

  it('persists only approved candidates with promotion provenance and derived_from links', () => {
    addObservation('observation-decision', {
      decision: 'Keep capture hooks non-throwing.',
    }, 1);
    const summaryMemoryId = finishAndSummarize();
    service.extractCandidates(startEvent.sessionId);
    const candidate = service.listCandidates({ sessionId: startEvent.sessionId })[0]!;

    const approved = service.approveCandidate(candidate.id);
    const approvedAgain = service.approveCandidate(candidate.id);

    expect(approved.status).toBe('approved');
    expect(approved.memoryId).toBeTruthy();
    expect(approved.memoryId).toMatch(new RegExp(MEMORY_ID_PATTERN, 'v'));
    expect(approvedAgain).toEqual(approved);
    expect(db.prepare('SELECT type, content FROM memory_item WHERE id = ?')
      .get(approved.memoryId)).toEqual({
      type: 'semantic',
      content: 'Keep capture hooks non-throwing.',
    });
    expect(db.prepare(`
      SELECT source_id, target_id, relation_type
      FROM memory_link WHERE source_id = ?
    `).get(approved.memoryId)).toEqual({
      source_id: approved.memoryId,
      target_id: summaryMemoryId,
      relation_type: 'derived_from',
    });
    expect(repository.listProvenance({ memoryId: approved.memoryId! })).toEqual([
      expect.objectContaining({
        observationId: 'observation-decision',
        derivationType: 'promotion',
      }),
    ]);
    expect(telemetry).toContainEqual(expect.objectContaining({
      action: 'approved',
      candidateId: candidate.id,
      memoryId: approved.memoryId,
    }));
  });

  it('rejects candidates without making them recallable and records later usage telemetry', () => {
    addObservation('observation-procedure', {
      procedure: 'Unsafe release',
      steps: ['Skip tests', 'Deploy directly'],
    }, 1);
    finishAndSummarize();
    service.extractCandidates(startEvent.sessionId);
    const candidate = service.listCandidates({ sessionId: startEvent.sessionId })[0]!;

    const rejected = service.rejectCandidate(candidate.id, 'unsafe recommendation');
    const rejectedAgain = service.rejectCandidate(candidate.id, 'duplicate review');

    expect(rejected.status).toBe('rejected');
    expect(rejected.memoryId).toBeNull();
    expect(rejectedAgain).toEqual(rejected);
    expect(db.prepare(`
      SELECT COUNT(*) AS count FROM memory_item WHERE type = 'procedural'
    `).get()).toEqual({ count: 0 });
    expect(telemetry).toContainEqual(expect.objectContaining({
      action: 'rejected',
      reason: 'unsafe recommendation',
    }));

    service.recordUsage('approved-memory', 'used');
    expect(telemetry).toContainEqual({
      action: 'usage',
      memoryId: 'approved-memory',
      usageOutcome: 'used',
    });
  });
});
