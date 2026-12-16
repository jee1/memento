import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentIntegrationSchemaMigration } from '../../../infrastructure/database/sqlite/migration/migrations/035-agent-integration-schema.js';
import { SqliteAgentIntegrationRepository } from '../../../infrastructure/database/repositories/sqlite-agent-integration-repository.js';
import { AgentIntegrationError, AgentLifecycleService, EXPIRED_SESSION_BATCH_SIZE } from './agent-lifecycle-service.js';

const startEvent = {
  contractVersion: 1,
  eventId: 'evt-start',
  eventType: 'SESSION_START' as const,
  occurredAt: '2026-06-06T00:00:00.000Z',
  adapterName: 'codex',
  adapterVersion: '1.0.0',
  sessionId: 'session-1',
  sequenceNo: 0,
  scope: { ownerId: 'owner-1', projectId: 'project-1', processId: 'issue-454' },
  payloadJson: '{"client_version":"1.0.0"}',
  payloadSha256: 'a'.repeat(64),
  redactionMetadataJson: '{}',
  captureStatus: 'ACCEPTED' as const,
};

describe('AgentLifecycleService', () => {
  let db: Database.Database;
  let repository: SqliteAgentIntegrationRepository;
  let service: AgentLifecycleService;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AgentIntegrationSchemaMigration().up(db);
    repository = new SqliteAgentIntegrationRepository(db);
    service = new AgentLifecycleService(repository, {
      retentionDays: 30,
      abandonedTtlMs: 60_000,
      terminalGraceMs: 300_000,
      now: () => new Date('2026-06-06T00:00:10.000Z'),
    });
  });

  afterEach(() => {
    db.close();
  });

  it('creates an active session and its start observation', () => {
    const result = service.capture(startEvent);

    expect(result.status).toBe('ACCEPTED');
    expect(result.lateArrival).toBe(false);
    expect(repository.getSession('session-1')).toMatchObject({
      status: 'ACTIVE',
      adapterName: 'codex',
      maxSequenceNo: 0,
    });
    expect(repository.countObservations('session-1')).toBe(1);
  });

  it('returns the existing observation for an identical idempotent retry', () => {
    const first = service.capture(startEvent);
    const duplicate = service.capture(startEvent);

    expect(duplicate).toMatchObject({
      status: 'DUPLICATE',
      observationId: first.observationId,
    });
    expect(repository.countObservations('session-1')).toBe(1);
  });

  it('rejects the same idempotency key with a different redacted hash', () => {
    service.capture(startEvent);

    expect(() =>
      service.capture({ ...startEvent, payloadSha256: 'b'.repeat(64) }),
    ).toThrowError(
      expect.objectContaining<Partial<AgentIntegrationError>>({
        reasonCode: 'IDEMPOTENCY_CONFLICT',
        httpStatus: 409,
      }),
    );
  });

  it('accepts sequence inversion as a late arrival', () => {
    service.capture(startEvent);
    service.capture({
      ...startEvent,
      eventId: 'evt-high',
      eventType: 'USER_PROMPT',
      sequenceNo: 3,
      payloadSha256: 'c'.repeat(64),
    });

    const late = service.capture({
      ...startEvent,
      eventId: 'evt-low',
      eventType: 'TOOL_RESULT',
      sequenceNo: 2,
      payloadSha256: 'd'.repeat(64),
      toolName: 'exec_command',
      outcome: 'success',
    });

    expect(late.lateArrival).toBe(true);
    expect(repository.getSession('session-1')?.maxSequenceNo).toBe(3);
  });

  it('stores terminal late arrivals within five minutes without reopening the session', () => {
    service.capture(startEvent);
    service.capture({
      ...startEvent,
      eventId: 'evt-stop',
      eventType: 'STOP',
      sequenceNo: 4,
      occurredAt: '2026-06-06T00:00:05.000Z',
      payloadSha256: 'e'.repeat(64),
      outcome: 'completed',
    });

    const late = service.capture({
      ...startEvent,
      eventId: 'evt-terminal-late',
      eventType: 'TOOL_RESULT',
      sequenceNo: 3,
      occurredAt: '2026-06-06T00:04:59.000Z',
      payloadSha256: 'f'.repeat(64),
      outcome: 'success',
    });

    expect(late.lateArrival).toBe(true);
    expect(repository.getSession('session-1')?.status).toBe('COMPLETED');
  });

  it('rejects events received after the terminal grace window', () => {
    service.capture(startEvent);
    service.capture({
      ...startEvent,
      eventId: 'evt-stop',
      eventType: 'STOP',
      sequenceNo: 1,
      occurredAt: '2026-06-06T00:00:05.000Z',
      payloadSha256: '1'.repeat(64),
      outcome: 'completed',
    });

    const afterGrace = new AgentLifecycleService(repository, {
      retentionDays: 30,
      abandonedTtlMs: 60_000,
      terminalGraceMs: 300_000,
      now: () => new Date('2026-06-06T00:05:11.000Z'),
    });

    expect(() =>
      afterGrace.capture({
        ...startEvent,
        eventId: 'evt-too-late',
        eventType: 'TOOL_RESULT',
        sequenceNo: 2,
        payloadSha256: '2'.repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ reasonCode: 'INVALID_SESSION_STATE' }));
  });

  it('marks inactive non-terminal sessions abandoned after the configured TTL', () => {
    service.capture(startEvent);

    const count = service.abandonExpiredSessions(new Date('2026-06-06T00:01:01.000Z'));

    expect(count).toBe(1);
    expect(repository.getSession('session-1')?.status).toBe('ABANDONED');
  });

  it('does not rewrite a failed terminal session as abandoned', () => {
    service.capture(startEvent);
    service.capture({
      ...startEvent,
      eventId: 'evt-failed-stop',
      eventType: 'STOP',
      sequenceNo: 1,
      payloadSha256: '7'.repeat(64),
      outcome: 'failed',
    });

    expect(service.abandonExpiredSessions(new Date('2026-06-06T00:10:00.000Z'))).toBe(0);
    expect(repository.getSession('session-1')?.status).toBe('DEGRADED');
  });

  it('requests a summary after stop and retries it for an idempotent stop replay', () => {
    const summarize = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('temporary summary failure');
      })
      .mockReturnValue({ status: 'CREATED', memoryId: 'summary-1', observationCount: 2 });
    service = new AgentLifecycleService(repository, {
      now: () => new Date('2026-06-06T00:00:10.000Z'),
    }, { summarize });
    service.capture(startEvent);
    const stop = {
      ...startEvent,
      eventId: 'evt-stop-summary',
      eventType: 'STOP' as const,
      sequenceNo: 1,
      payloadSha256: '6'.repeat(64),
      outcome: 'completed',
    };

    expect(service.capture(stop).status).toBe('ACCEPTED');
    expect(service.capture(stop).status).toBe('DUPLICATE');
    expect(summarize).toHaveBeenNthCalledWith(1, 'session-1');
    expect(summarize).toHaveBeenNthCalledWith(2, 'session-1');
  });

  it('requests summaries for sessions newly marked abandoned', () => {
    const summarize = vi.fn();
    service = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:00:10.000Z'),
    }, { summarize });
    service.capture(startEvent);

    expect(service.abandonExpiredSessions(new Date('2026-06-06T00:01:01.000Z'))).toBe(1);
    expect(summarize).toHaveBeenCalledWith('session-1');
  });

  it('sweeps expired sessions in batches, committing each close before summarizing that one session', async () => {
    const total = EXPIRED_SESSION_BATCH_SIZE * 2 + 3;
    const closedAtSummary: Array<{ committed: boolean; closed: number }> = [];
    const summarize = vi.fn(() => {
      const { n } = db.prepare(`SELECT COUNT(*) AS n FROM agent_session WHERE status = 'ABANDONED'`).get() as { n: number };
      closedAtSummary.push({ committed: !db.inTransaction, closed: n });
    });
    service = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:00:10.000Z'),
    }, { summarize });
    for (let i = 0; i < total; i++) {
      service.capture({ ...startEvent, sessionId: `session-batch-${i}`, eventId: `evt-batch-${i}` });
    }
    const late = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:01:01.000Z'),
    }, { summarize });

    const listCandidates = vi.spyOn(repository, 'listExpiredSessionIds');
    let checks = 0;
    expect(await late.sweepExpiredSessions(() => checks++ >= 3)).toBe(EXPIRED_SESSION_BATCH_SIZE * 2);
    expect(await late.sweepExpiredSessions()).toBe(3);
    // 후보는 묶음마다 한 번 고른다
    expect(listCandidates).toHaveBeenCalledTimes(3);
    expect(summarize).toHaveBeenCalledTimes(total);
    // 요약할 때마다 닫힌 세션은 지금 요약하는 세션까지다
    expect(closedAtSummary).toEqual(closedAtSummary.map((_, i) => ({ committed: true, closed: i + 1 })));
  });

  it('skips the sweep while the agent schema is not ready', async () => {
    vi.spyOn(repository, 'schemaReady').mockReturnValue(false);
    const listCandidates = vi.spyOn(repository, 'listExpiredSessionIds');
    expect(await service.sweepExpiredSessions()).toBe(0);
    expect(listCandidates).not.toHaveBeenCalled();
  });

  it('does not touch the database once told to stop', async () => {
    const closedDb = new Database(':memory:');
    const closedService = new AgentLifecycleService(new SqliteAgentIntegrationRepository(closedDb));
    closedDb.close();
    expect(await closedService.sweepExpiredSessions(() => true)).toBe(0);
  });

  it('ends a batch early when slow summaries use up its time budget', async () => {
    const summarize = vi.fn(() => {
      const until = Date.now() + 40;
      while (Date.now() < until) { /* 관찰이 많은 세션의 요약처럼 오래 걸린다 */ }
    });
    service = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:00:10.000Z'),
    }, { summarize });
    for (let i = 0; i < EXPIRED_SESSION_BATCH_SIZE; i++) {
      service.capture({ ...startEvent, sessionId: `session-slow-${i}`, eventId: `evt-slow-${i}` });
    }
    const late = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:01:01.000Z'),
    }, { summarize });

    let checks = 0;
    const firstBatch = await late.sweepExpiredSessions(() => checks++ >= 2);
    expect(firstBatch).toBeGreaterThan(0);
    expect(firstBatch).toBeLessThan(EXPIRED_SESSION_BATCH_SIZE);
  });

  it('rejects events that do not match the session adapter contract or scope', () => {
    service.capture(startEvent);

    expect(() =>
      service.capture({
        ...startEvent,
        eventId: 'evt-wrong-adapter',
        eventType: 'USER_PROMPT',
        sequenceNo: 1,
        adapterName: 'claude-code',
        payloadSha256: '8'.repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ reasonCode: 'INVALID_SESSION_STATE' }));
  });

  it('applies abandoned TTL before accepting a later lifecycle event', () => {
    service.capture(startEvent);
    const afterTtl = new AgentLifecycleService(repository, {
      retentionDays: 30,
      abandonedTtlMs: 60_000,
      terminalGraceMs: 300_000,
      now: () => new Date('2026-06-06T00:06:00.000Z'),
    });

    expect(() =>
      afterTtl.capture({
        ...startEvent,
        eventId: 'evt-after-abandon',
        eventType: 'USER_PROMPT',
        sequenceNo: 1,
        payloadSha256: '9'.repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ reasonCode: 'INVALID_SESSION_STATE' }));
    expect(repository.getSession('session-1')?.status).toBe('ABANDONED');
  });

  it('leaves other expired sessions to the scheduled sweep when capturing an event', () => {
    const summarize = vi.fn();
    service.capture(startEvent);
    service.capture({
      ...startEvent,
      eventId: 'evt-other-start',
      sessionId: 'session-other',
      scope: { ownerId: 'owner-2', projectId: 'project-2' },
      payloadSha256: '3'.repeat(64),
    });
    const afterTtl = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:06:00.000Z'),
    }, { summarize });

    afterTtl.capture({
      ...startEvent,
      eventId: 'evt-new-start',
      sessionId: 'session-new',
      occurredAt: '2026-06-06T00:06:00.000Z',
      payloadSha256: '4'.repeat(64),
    });
    expect(() =>
      afterTtl.capture({
        ...startEvent,
        eventId: 'evt-own-late',
        eventType: 'USER_PROMPT',
        sequenceNo: 1,
        payloadSha256: '5'.repeat(64),
      }),
    ).toThrowError(expect.objectContaining({ reasonCode: 'INVALID_SESSION_STATE' }));

    expect(repository.getSession('session-other')?.status).toBe('ACTIVE');
    expect(summarize.mock.calls).toEqual([['session-1']]);
    expect(afterTtl.abandonExpiredSessions()).toBe(1);
    expect(repository.getSession('session-other')?.status).toBe('ABANDONED');
  });

  it('does not expire a session for an event whose identity does not match it', () => {
    service.capture(startEvent);
    const afterTtl = new AgentLifecycleService(repository, {
      abandonedTtlMs: 60_000,
      now: () => new Date('2026-06-06T00:06:00.000Z'),
    });

    for (const scope of [{ ownerId: 'owner-2', projectId: 'project-1', processId: 'issue-454' }, {}]) {
      expect(() =>
        afterTtl.capture({
          ...startEvent,
          eventId: `evt-foreign-${Object.keys(scope).length}`,
          eventType: 'USER_PROMPT',
          sequenceNo: 1,
          scope,
          payloadSha256: '6'.repeat(64),
        }),
      ).toThrowError(expect.objectContaining({ reasonCode: 'INVALID_SESSION_STATE' }));
    }
    expect(() => afterTtl.capture({ ...startEvent, eventId: 'evt-restart', scope: { ownerId: 'owner-2' } }))
      .toThrowError(expect.objectContaining({ reasonCode: 'INVALID_SESSION_STATE' }));
    expect(repository.getSession('session-1')?.status).toBe('ACTIVE');
  });

  it('links memories to observations and traces their source session', () => {
    const capture = service.capture(startEvent);
    db.prepare('INSERT INTO memory_item (id) VALUES (?)').run('memory-1');

    const provenance = service.linkProvenance({
      memoryId: 'memory-1',
      sessionId: 'session-1',
      observationId: capture.observationId,
      derivationType: 'agent_capture',
    });
    const trace = service.getProvenance({ memoryId: 'memory-1', direction: 'sources' });

    expect(provenance.memoryId).toBe('memory-1');
    expect(trace.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'memory', id: 'memory-1' }),
        expect.objectContaining({ kind: 'observation', id: capture.observationId }),
        expect.objectContaining({ kind: 'session', id: 'session-1' }),
      ]),
    );
  });

  it('respects provenance direction and depth bounds', () => {
    const capture = service.capture(startEvent);
    db.prepare('INSERT INTO memory_item (id) VALUES (?)').run('memory-1');
    service.linkProvenance({
      memoryId: 'memory-1',
      sessionId: 'session-1',
      observationId: capture.observationId,
      derivationType: 'agent_capture',
    });

    expect(service.getProvenance({
      observationId: capture.observationId,
      direction: 'derived',
      maxDepth: 1,
    })).toMatchObject({
      nodes: expect.arrayContaining([
        expect.objectContaining({ kind: 'observation', id: capture.observationId }),
        expect.objectContaining({ kind: 'memory', id: 'memory-1' }),
      ]),
      edges: [
        expect.objectContaining({
          from: `observation:${capture.observationId}`,
          to: 'memory:memory-1',
        }),
      ],
      truncated: false,
    });

    const bounded = service.getProvenance({
      memoryId: 'memory-1',
      direction: 'sources',
      maxDepth: 1,
    });
    expect(bounded.nodes).not.toContainEqual(
      expect.objectContaining({ kind: 'session', id: 'session-1' }),
    );
    expect(bounded.truncated).toBe(true);
  });

  it('rejects provenance links to missing capture sources', () => {
    db.prepare('INSERT INTO memory_item (id) VALUES (?)').run('memory-1');

    expect(() =>
      service.linkProvenance({
        memoryId: 'memory-1',
        sessionId: 'missing-session',
        observationId: 'missing-observation',
        derivationType: 'agent_capture',
      }),
    ).toThrowError(expect.objectContaining({ reasonCode: 'SESSION_NOT_STARTED' }));
  });

  it('expires observation payloads while preserving audit rows and provenance', () => {
    const capture = service.capture(startEvent);
    db.prepare('INSERT INTO memory_item (id) VALUES (?)').run('memory-1');
    service.linkProvenance({
      memoryId: 'memory-1',
      sessionId: 'session-1',
      observationId: capture.observationId,
      derivationType: 'agent_capture',
    });

    const result = service.enforceRetention(new Date('2026-07-07T00:00:11.000Z'));
    const observation = repository.getObservation(capture.observationId);

    expect(result.payloadsCleared).toBe(1);
    expect(observation).toMatchObject({ payloadJson: null, status: 'ACCEPTED' });
    expect(service.getProvenance({ memoryId: 'memory-1' }).edges).toHaveLength(2);
  });

  it('paginates the canonical timeline and returns session aggregates', () => {
    service.capture(startEvent);
    for (let sequenceNo = 1; sequenceNo <= 3; sequenceNo += 1) {
      service.capture({
        ...startEvent,
        eventId: `evt-${sequenceNo}`,
        eventType: sequenceNo === 2 ? 'TOOL_RESULT' : 'USER_PROMPT',
        sequenceNo,
        payloadSha256: String(sequenceNo).repeat(64),
      });
    }

    const firstPage = service.listObservations('session-1', { limit: 2 });
    const secondPage = service.listObservations('session-1', {
      limit: 2,
      cursor: firstPage.nextCursor!,
    });

    expect(firstPage.items.map(item => item.sequenceNo)).toEqual([0, 1]);
    expect(secondPage.items.map(item => item.sequenceNo)).toEqual([2, 3]);
    expect(firstPage.aggregate).toMatchObject({
      total: 4,
      late: 0,
      byEventType: { SESSION_START: 1, USER_PROMPT: 2, TOOL_RESULT: 1 },
      byStatus: { ACCEPTED: 4 },
    });
  });

  it('delegates session pages and dashboard aggregates to the repository', () => {
    service.capture(startEvent);

    expect(service.listSessions({ ownerId: 'owner-1' })).toMatchObject({
      items: [
        {
          session: { id: 'session-1' },
          aggregate: { total: 1, byStatus: { ACCEPTED: 1 } },
        },
      ],
      nextCursor: null,
    });
    expect(service.getDashboardAggregate()).toMatchObject({
      sessionsTotal: 1,
      sessionsByStatus: { ACTIVE: 1 },
      observationsTotal: 1,
      observationsByStatus: { ACCEPTED: 1 },
    });
  });

  it('exports a session and deletes capture rows while preserving deleted provenance', () => {
    const capture = service.capture(startEvent);
    db.prepare('INSERT INTO memory_item (id) VALUES (?)').run('memory-1');
    service.linkProvenance({
      memoryId: 'memory-1',
      sessionId: 'session-1',
      observationId: capture.observationId,
      derivationType: 'agent_capture',
    });

    expect(service.exportSession('session-1')).toMatchObject({
      session: { id: 'session-1' },
      observations: [expect.objectContaining({ id: capture.observationId })],
      provenance: [expect.objectContaining({ memoryId: 'memory-1' })],
    });

    expect(service.deleteSession('session-1')).toBe(true);
    expect(repository.getSession('session-1')).toBeNull();
    expect(repository.countObservations('session-1')).toBe(0);
    expect(service.getProvenance({ memoryId: 'memory-1' }).nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'observation', sourceDeleted: true }),
        expect.objectContaining({ kind: 'session', sourceDeleted: true }),
      ]),
    );
  });

  it('exports every observation when a session exceeds one read page', () => {
    service.capture(startEvent);
    for (let sequenceNo = 1; sequenceNo <= 101; sequenceNo += 1) {
      service.capture({
        ...startEvent,
        eventId: `evt-export-${sequenceNo}`,
        eventType: 'USER_PROMPT',
        sequenceNo,
        payloadSha256: sequenceNo.toString(16).padStart(64, '0'),
      });
    }

    expect(service.exportSession('session-1')?.observations).toHaveLength(102);
  });
});
