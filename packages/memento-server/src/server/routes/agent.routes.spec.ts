import Database from 'better-sqlite3';
import express from 'express';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentContextInjectionService,
  AgentIntegrationSchemaMigration,
  AgentMemoryPromotionSchemaMigration,
  type AgentContextRecallResult,
} from '@memento/core';
import { createAgentRouter } from './agent.routes.js';

function event(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: 1,
    event_id: 'evt-start',
    event_type: 'SESSION_START',
    occurred_at: '2026-06-06T00:00:00.000Z',
    adapter_name: 'codex',
    adapter_version: '1.0.0',
    session_id: 'session-1',
    sequence_no: 0,
    scope: {
      owner_id: 'owner-1',
      project_id: 'project-1',
      process_id: 'issue-454',
    },
    payload: { client_version: '1.0.0' },
    ...overrides,
  };
}

describe('agent integration routes', () => {
  let db: Database.Database;
  let router: ReturnType<typeof createAgentRouter>;
  let response: Partial<Response>;
  let buildContext: ReturnType<typeof vi.fn>;

  const recallResult: AgentContextRecallResult = {
    status: 'ok',
    query: 'project context',
    contextText: 'Reuse the established context packer.',
    selected: [{
      id: 'memory-selected',
      content: 'Reuse the established context packer.',
      type: 'procedural',
      relevance: 0.95,
      importance: 0.8,
      createdAt: '2026-06-05T00:00:00.000Z',
      provenanceConfidence: 1,
      privacyScope: 'private',
      ownerId: 'owner-1',
      projectId: 'project-1',
      processId: 'issue-467',
      sessionId: 'previous-session',
      topics: ['agent-memory'],
      score: 0.93,
      scopeLevel: 'project',
      tokenEstimate: 20,
      selectionReason: 'selected_by_score',
    }],
    excluded: [{
      id: 'memory-excluded',
      reason: 'token_budget_exceeded',
      score: 0.82,
      tokenEstimate: 40,
    }],
    tokenUsage: { budget: 128, used: 20, remaining: 108 },
    degradedReasons: [],
  };

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
      CREATE TABLE memory_item (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL DEFAULT 'episodic',
        content TEXT NOT NULL DEFAULT '',
        importance REAL DEFAULT 0.5,
        privacy_scope TEXT DEFAULT 'private',
        tags TEXT,
        source TEXT,
        origin_source TEXT,
        owner_id TEXT,
        process_id TEXT,
        session_id TEXT,
        project_id TEXT,
        source_session_id TEXT,
        confidence REAL,
        is_deleted INTEGER DEFAULT 0,
        superseded_by TEXT,
        created_at TEXT
      );
      CREATE TABLE memory_link (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        created_at TEXT,
        UNIQUE(source_id, target_id, relation_type)
      );
      CREATE TABLE telemetry_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        request_id TEXT NOT NULL,
        owner_id TEXT,
        latency_ms INTEGER,
        outcome TEXT NOT NULL,
        error_code TEXT,
        extra_data TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE telemetry_daily_metrics (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        event_type TEXT NOT NULL,
        owner_id TEXT NOT NULL DEFAULT '',
        event_count INTEGER NOT NULL DEFAULT 0,
        avg_latency_ms REAL,
        error_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE(date, event_type, owner_id)
      )
    `);
    await new AgentIntegrationSchemaMigration().up(db);
    await new AgentMemoryPromotionSchemaMigration().up(db);
    buildContext = vi.fn().mockResolvedValue(recallResult);
    router = createAgentRouter(db, {
      now: () => new Date('2026-06-06T00:00:10.000Z'),
      contextInjectionService: new AgentContextInjectionService({
        recallService: { buildContext },
        now: () => new Date('2026-06-06T00:00:10.000Z'),
        nowMs: (() => {
          let current = 1_000;
          return () => {
            const value = current;
            current += 20;
            return value;
          };
        })(),
        createId: (() => {
          let sequence = 0;
          return () => `injection-${sequence += 1}`;
        })(),
      }),
      initialInjectionTokenBudget: 128,
    });
    response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
    };
  });

  afterEach(() => {
    db.close();
  });

  async function invoke(
    method: 'get' | 'post' | 'delete',
    path: string,
    request: Partial<Request> = {},
  ) {
    const layer = router.stack.find(
      candidate => candidate.route?.path === path && candidate.route.methods[method],
    );
    expect(layer?.route).toBeTruthy();
    // 마지막 레이어가 핸들러다(앞 레이어는 operatorOnly 같은 가드).
    await layer!.route!.stack.at(-1)!.handle(
      {
        body: {},
        params: {},
        query: {},
        ...request,
      } as Request,
      response as Response,
      vi.fn(),
    );
  }

  it('withholds the memory text of the initial injection from a token without read scope, and still records the session', async () => {
    await invoke('post', '/sessions', {
      body: event({ payload: { client_version: '1.0.0', initial_context: 'Continue issue 466' } }),
      programmaticAuth: { keyId: 'write-only', scopes: ['tools:write'] },
    } as Partial<Request>);

    expect(buildContext).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(201);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      initial_injection: null,
      injection_withheld: 'read_scope',
      session: { id: 'session-1', status: expect.any(String) },
    }));
    expect(JSON.stringify((response.json as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('Reuse the established context packer.');
  });

  it('returns the initial injection to a token that can read', async () => {
    await invoke('post', '/sessions', {
      body: event({ payload: { client_version: '1.0.0', initial_context: 'Continue issue 466' } }),
      programmaticAuth: { keyId: 'read-write', scopes: ['tools:read', 'tools:write'] },
    } as Partial<Request>);

    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      initial_injection: expect.objectContaining({ context_text: 'Reuse the established context packer.' }),
    }));
  });

  it('publishes schema readiness and lifecycle capabilities', async () => {
    await invoke('get', '/capabilities');

    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      contract_versions: [1],
      event_types: ['SESSION_START', 'USER_PROMPT', 'TOOL_RESULT', 'PRE_COMPACT', 'STOP'],
      schema_ready: true,
      limits: expect.objectContaining({
        event_payload_bytes: 32768,
        batch_events: 50,
        batch_payload_bytes: 524288,
      }),
      features: expect.objectContaining({
        pre_compact_injection: true,
      }),
    }));
  });

  it('serves capabilities through the mounted HTTP admin agent API path', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1/agent', router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));

    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const httpResponse = await fetch(`http://127.0.0.1:${port}/api/v1/agent/capabilities`);
      const payload = await httpResponse.json() as Record<string, unknown>;

      expect(httpResponse.status).toBe(200);
      expect(payload).toMatchObject({
        contract_versions: [1],
        schema_ready: true,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  });

  it('returns payload-free recent operations status', async () => {
    await invoke('post', '/sessions', {
      body: event({
        payload: {
          client_version: '1.0.0',
        },
      }),
    });
    db.prepare(`
      INSERT INTO telemetry_events (
        id, event_type, request_id, owner_id, latency_ms,
        outcome, error_code, extra_data, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'telemetry-injection-1',
      'agent.injection.completed',
      'agent-injection:injection-status',
      'owner-1',
      12,
      'failure',
      'VECTOR_PROVIDER_UNAVAILABLE',
      JSON.stringify({
        injection_id: 'injection-status',
        session_id: 'session-1',
        context_text: 'must-not-appear',
      }),
      '2026-06-06T00:00:09.000Z',
    );

    await invoke('get', '/operations/status', {
      query: { since: '2026-06-05T00:00:00.000Z', limit: '10' },
    });

    const payload = vi.mocked(response.json!).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      counts: {
        captures: 1,
        injections: 2,
        dropped: 0,
        degraded: 1,
      },
    });
    expect(JSON.stringify(payload)).not.toContain('must-not-appear');
    expect(JSON.stringify(payload)).not.toContain('payload_json');
    expect(payload.recent_events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'capture',
        session_id: 'session-1',
        status: 'ACCEPTED',
      }),
      expect.objectContaining({
        kind: 'injection',
        session_id: 'session-1',
        status: 'degraded',
        reason_code: 'VECTOR_PROVIDER_UNAVAILABLE',
      }),
    ]));
  });

  it('returns a versioned initial injection bundle and records detailed telemetry', async () => {
    await invoke('post', '/sessions', {
      body: event({
        payload: {
          client_version: '1.0.0',
          working_directory: '/workspace/memento',
          initial_context: 'Continue issue 466',
        },
      }),
    });

    expect(buildContext).toHaveBeenCalledWith(expect.objectContaining({
      query: 'Continue issue 466',
      scope: {
        ownerId: 'owner-1',
        projectId: 'project-1',
        processId: 'issue-454',
        sessionId: 'session-1',
      },
      tokenBudget: 128,
    }));
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      initial_injection: expect.objectContaining({
        bundle_version: 1,
        injection_id: 'injection-1',
        trigger: 'session_start',
        status: 'ok',
        context_text: 'Reuse the established context packer.',
        items: [
          expect.objectContaining({
            memory_id: 'memory-selected',
            score: 0.93,
            token_estimate: 20,
          }),
        ],
        exclusions: [
          expect.objectContaining({
            memory_id: 'memory-excluded',
            reason: 'token_budget_exceeded',
          }),
        ],
      }),
    }));

    const telemetry = db.prepare(`
      SELECT event_type, latency_ms, outcome, extra_data
      FROM telemetry_events
      WHERE event_type = 'agent.injection.completed'
    `).get() as {
      event_type: string;
      latency_ms: number;
      outcome: string;
      extra_data: string;
    };
    expect(telemetry).toMatchObject({
      event_type: 'agent.injection.completed',
      latency_ms: 20,
      outcome: 'success',
    });
    expect(JSON.parse(telemetry.extra_data)).toMatchObject({
      injection_id: 'injection-1',
      trigger: 'session_start',
      candidate_count: 2,
      selected: [{
        memory_id: 'memory-selected',
        score: 0.93,
        token_estimate: 20,
      }],
      exclusions: [{
        memory_id: 'memory-excluded',
        reason: 'token_budget_exceeded',
        score: 0.82,
      }],
      token_budget: 128,
      token_used: 20,
      budget_exceeded: false,
    });
  });

  it('uses the current context summary and event budget for pre-compact injection', async () => {
    await invoke('post', '/sessions', { body: event() });
    buildContext.mockClear();
    response.json = vi.fn().mockReturnThis();

    await invoke('post', '/sessions/:id\\:pre-compact', {
      params: { id: 'session-1' },
      body: event({
        event_id: 'evt-compact',
        event_type: 'PRE_COMPACT',
        sequence_no: 1,
        payload: {
          context_summary: 'Current implementation and failing test context',
          token_budget: 256,
        },
      }),
    });

    expect(buildContext).toHaveBeenCalledWith(expect.objectContaining({
      query: 'Current implementation and failing test context',
      tokenBudget: 256,
      scope: expect.objectContaining({
        ownerId: 'owner-1',
        sessionId: 'session-1',
      }),
    }));
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      injection: expect.objectContaining({
        bundle_version: 1,
        trigger: 'pre_compact',
      }),
    }));
  });

  it('keeps session capture non-blocking when an injected implementation rejects', async () => {
    router = createAgentRouter(db, {
      now: () => new Date('2026-06-06T00:00:10.000Z'),
      contextInjectionService: {
        build: async () => {
          throw new Error('unexpected adapter boundary failure');
        },
      },
    });

    await invoke('post', '/sessions', { body: event() });

    expect(response.status).toHaveBeenCalledWith(201);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ status: 'ACTIVE' }),
      initial_injection: null,
    }));
  });

  it('links later usage and exposes p50/p95 and budget metrics', async () => {
    await invoke('post', '/sessions', { body: event() });
    const start = vi.mocked(response.json).mock.calls.at(-1)?.[0] as {
      initial_injection: { injection_id: string };
    };
    response.status = vi.fn().mockReturnThis();
    response.json = vi.fn().mockReturnThis();

    await invoke('post', '/sessions/:id/injections/:injectionId/usage', {
      params: {
        id: 'session-1',
        injectionId: start.initial_injection.injection_id,
      },
      body: {
        observation_id: 'observation-tool-1',
        tool_name: 'exec_command',
        used_memory_ids: ['memory-selected'],
      },
    });

    expect(response.status).toHaveBeenCalledWith(202);
    expect(response.json).toHaveBeenCalledWith({
      accepted: true,
      injection_id: start.initial_injection.injection_id,
    });
    expect(db.prepare(`
      SELECT event_type, request_id, extra_data
      FROM telemetry_events
      WHERE event_type = 'agent.injection.used'
    `).get()).toEqual(expect.objectContaining({
      event_type: 'agent.injection.used',
      request_id: `agent-injection:${start.initial_injection.injection_id}`,
      extra_data: expect.stringContaining('"tool_name":"exec_command"'),
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/injections/metrics');
    expect(response.json).toHaveBeenCalledWith({
      sample_count: 1,
      p50_latency_ms: 20,
      p95_latency_ms: 20,
      average_token_budget: 128,
      average_token_used: 20,
      budget_exceeded_count: 0,
      budget_exceeded_rate: 0,
    });
  });

  it('starts, reads, paginates, and stops a session', async () => {
    await invoke('post', '/sessions', { body: event() });
    expect(response.status).toHaveBeenCalledWith(201);

    response.status = vi.fn().mockReturnThis();
    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/observations:ingest', {
      body: {
        events: [
          event({
            event_id: 'evt-prompt',
            event_type: 'USER_PROMPT',
            sequence_no: 1,
            payload: { content: 'hello', content_format: 'text' },
          }),
        ],
      },
    });
    expect(response.json).toHaveBeenCalledWith({
      results: [expect.objectContaining({ event_id: 'evt-prompt', status: 'ACCEPTED' })],
    });

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions/:id', { params: { id: 'session-1' } });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ id: 'session-1', status: 'ACTIVE' }),
      aggregate: expect.objectContaining({ total: 2 }),
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions/:id/observations', {
      params: { id: 'session-1' },
      query: { limit: '1' },
    });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      observations: [expect.objectContaining({ sequence_no: 0 })],
      next_cursor: expect.any(String),
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/sessions/:id\\:stop', {
      params: { id: 'session-1' },
      body: event({
        event_id: 'evt-stop',
        event_type: 'STOP',
        sequence_no: 2,
        payload: { outcome: 'completed' },
      }),
    });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ status: 'COMPLETED' }),
      result: expect.objectContaining({ status: 'ACCEPTED' }),
      summary_job_id: expect.any(String),
    }));
    const stopped = vi.mocked(response.json).mock.calls.at(-1)?.[0] as {
      summary_job_id: string;
    };
    expect(db.prepare(`
      SELECT type, session_id, source_session_id
      FROM memory_item WHERE id = ?
    `).get(stopped.summary_job_id)).toEqual({
      type: 'episodic',
      session_id: 'session-1',
      source_session_id: 'session-1',
    });
    expect(db.prepare(`
      SELECT event_type, outcome, extra_data
      FROM telemetry_events
      WHERE event_type = 'agent.summary.completed'
    `).get()).toEqual(expect.objectContaining({
      event_type: 'agent.summary.completed',
      outcome: 'success',
      extra_data: expect.stringContaining('"observation_count":3'),
    }));
  });

  it('lists sessions with filters, cursor pagination, and dashboard aggregate', async () => {
    await invoke('post', '/sessions', { body: event() });
    response.status = vi.fn().mockReturnThis();
    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/sessions', {
      body: event({
        event_id: 'evt-start-2',
        session_id: 'session-2',
        adapter_name: 'claude-code',
        occurred_at: '2026-06-06T00:00:01.000Z',
      }),
    });

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions', {
      query: { limit: '1', adapter_name: 'claude-code' },
    });

    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      sessions: [
        expect.objectContaining({
          session: expect.objectContaining({
            id: 'session-2',
            adapter_name: 'claude-code',
          }),
          aggregate: expect.objectContaining({ total: 1 }),
        }),
      ],
      next_cursor: null,
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions/aggregate');
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      sessions_total: 2,
      sessions_by_status: { ACTIVE: 2 },
      observations_total: 2,
      observations_by_event_type: { SESSION_START: 2 },
    }));
  });

  it('returns safe observation metadata without payload or redacted values', async () => {
    const secret = ['sk', 'live', 'SAFE_DTO_SECRET_12345678901234567890'].join('_');
    await invoke('post', '/sessions', {
      body: event({
        payload: {
          client_version: '1.0.0',
          initial_context: `token=${secret} user@example.com`,
        },
      }),
    });

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions/:id/observations', {
      params: { id: 'session-1' },
    });
    const payload = vi.mocked(response.json).mock.calls.at(-1)?.[0] as {
      observations: Array<Record<string, unknown>>;
    };
    expect(payload.observations[0]).toEqual(expect.objectContaining({
      event_category: 'lifecycle',
      status: 'REDACTED',
      redaction_count: expect.any(Number),
      has_payload: true,
    }));
    expect(payload.observations[0]).not.toHaveProperty('payload_json');
    expect(payload.observations[0]).not.toHaveProperty('payload_sha256');
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(JSON.stringify(payload)).not.toContain('user@example.com');
  });

  it('returns session injection candidates with score, tokens, and used state', async () => {
    await invoke('post', '/sessions', { body: event() });
    const start = vi.mocked(response.json).mock.calls.at(-1)?.[0] as {
      initial_injection: { injection_id: string };
    };
    await invoke('post', '/sessions/:id/injections/:injectionId/usage', {
      params: {
        id: 'session-1',
        injectionId: start.initial_injection.injection_id,
      },
      body: {
        used_memory_ids: ['memory-selected'],
      },
    });

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions/:id/injections', {
      params: { id: 'session-1' },
    });
    expect(response.json).toHaveBeenCalledWith({
      injections: [
        expect.objectContaining({
          injection_id: start.initial_injection.injection_id,
          session_id: 'session-1',
          token_budget: 128,
          token_used: 20,
          candidates: expect.arrayContaining([
            expect.objectContaining({
              memory_id: 'memory-selected',
              decision: 'selected',
              score: 0.93,
              token_estimate: 20,
              used: true,
            }),
            expect.objectContaining({
              memory_id: 'memory-excluded',
              decision: 'excluded',
              used: false,
            }),
          ]),
        }),
      ],
      degraded: false,
    });
  });

  it('links and queries provenance, exports, and deletes session capture data', async () => {
    await invoke('post', '/sessions', { body: event() });
    const startResponse = vi.mocked(response.json).mock.calls.at(-1)?.[0] as {
      observation: { id: string };
    };
    db.prepare('INSERT INTO memory_item (id, session_id) VALUES (?, ?)').run(
      'memory-1',
      'session-1',
    );

    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/provenance', {
      body: {
        memory_id: 'memory-1',
        session_id: 'session-1',
        observation_id: startResponse.observation.id,
        derivation_type: 'agent_capture',
      },
    });
    expect(response.status).toHaveBeenCalledWith(201);

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/provenance', { query: { memory_id: 'memory-1' } });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      nodes: expect.arrayContaining([
        expect.objectContaining({ kind: 'memory', id: 'memory-1' }),
        expect.objectContaining({ kind: 'session', id: 'session-1' }),
      ]),
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/sessions/:id/export', { params: { id: 'session-1' } });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ id: 'session-1' }),
      observations: [
        expect.objectContaining({
          payload_json: expect.any(String),
          payload_sha256: expect.any(String),
          redaction_metadata_json: expect.any(String),
        }),
      ],
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('delete', '/sessions/:id', { params: { id: 'session-1' } });
    expect(response.status).toHaveBeenCalledWith(204);
    expect(response.send).toHaveBeenCalled();
  });

  it('returns bounded provenance detail with safe memory, observation, and session links', async () => {
    await invoke('post', '/sessions', { body: event() });
    const startResponse = vi.mocked(response.json).mock.calls.at(-1)?.[0] as {
      observation: { id: string };
    };
    db.prepare(`
      INSERT INTO memory_item (id, type, content, created_at, session_id)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      'memory-detail',
      'episodic',
      'Safe derived memory preview',
      '2026-06-06T00:00:20.000Z',
      'session-1',
    );
    await invoke('post', '/provenance', {
      body: {
        memory_id: 'memory-detail',
        session_id: 'session-1',
        observation_id: startResponse.observation.id,
        derivation_type: 'agent_capture',
      },
    });

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/provenance/detail', {
      query: { memory_id: 'memory-detail' },
    });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      edges: [
        expect.objectContaining({
          memory_id: 'memory-detail',
          observation_id: startResponse.observation.id,
          session_id: 'session-1',
        }),
      ],
      memories: [
        expect.objectContaining({
          id: 'memory-detail',
          content_preview: 'Safe derived memory preview',
        }),
      ],
      observations: [
        expect.objectContaining({
          id: startResponse.observation.id,
          event_category: 'lifecycle',
        }),
      ],
      sessions: [
        expect.objectContaining({ id: 'session-1' }),
      ],
    }));
  });

  it('dry-runs transcript import by default and commits only after full validation', async () => {
    const transcript = [
      JSON.stringify(event()),
      JSON.stringify(event({
        event_id: 'evt-prompt',
        event_type: 'USER_PROMPT',
        sequence_no: 1,
        payload: { content: 'hello', content_format: 'text' },
      })),
    ].join('\n');

    await invoke('post', '/transcripts/import', {
      body: { jsonl: transcript },
    });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      dry_run: true,
      valid: true,
      line_count: 2,
      accepted_count: 2,
    }));
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_session').get()).toEqual({ count: 0 });

    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/transcripts/import', {
      body: { jsonl: transcript, dry_run: false },
    });
    expect(response.status).toHaveBeenCalledWith(201);
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_session').get()).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_observation').get()).toEqual({ count: 2 });
  });

  it('rejects the full transcript before write and never reflects malformed input', async () => {
    const secret = 'TRANSCRIPT_SECRET_SHOULD_NOT_RETURN';
    const transcript = `${JSON.stringify(event())}\n{"payload":"${secret}"`;

    await invoke('post', '/transcripts/import', {
      body: { jsonl: transcript, dry_run: false },
    });

    expect(response.status).toHaveBeenCalledWith(400);
    const payload = vi.mocked(response.json).mock.calls.at(-1)?.[0];
    expect(JSON.stringify(payload)).not.toContain(secret);
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_session').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_observation').get()).toEqual({ count: 0 });
  });

  it('maps idempotency conflicts to the stable 409 error envelope', async () => {
    await invoke('post', '/sessions', { body: event() });

    response.status = vi.fn().mockReturnThis();
    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/observations:ingest', {
      body: {
        events: [event({ payload: { client_version: 'different' } })],
      },
    });

    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      status: 409,
      reason_code: 'IDEMPOTENCY_CONFLICT',
      retryable: false,
    }));
  });

  it('returns stable unsupported-version and batch-limit reason codes', async () => {
    await invoke('post', '/sessions', {
      body: event({ contract_version: 2 }),
    });
    expect(response.status).toHaveBeenCalledWith(422);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      reason_code: 'UNSUPPORTED_CONTRACT_VERSION',
    }));

    response.status = vi.fn().mockReturnThis();
    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/observations:ingest', {
      body: { events: Array.from({ length: 51 }, (_, index) => event({ event_id: `evt-${index}` })) },
    });
    expect(response.status).toHaveBeenCalledWith(413);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      reason_code: 'BATCH_TOO_LARGE',
    }));
  });

  it('returns ordered partial-success results for independently invalid batch events', async () => {
    await invoke('post', '/sessions', { body: event() });
    response.status = vi.fn().mockReturnThis();
    response.json = vi.fn().mockReturnThis();

    await invoke('post', '/observations:ingest', {
      body: {
        events: [
          event({
            event_id: 'evt-valid',
            event_type: 'USER_PROMPT',
            sequence_no: 1,
            payload: { content: 'hello', content_format: 'text' },
          }),
          event({
            event_id: 'evt-missing-session',
            event_type: 'USER_PROMPT',
            session_id: 'missing-session',
            sequence_no: 1,
            payload: { content: 'hello', content_format: 'text' },
          }),
        ],
      },
    });

    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).toHaveBeenCalledWith({
      results: [
        expect.objectContaining({ event_id: 'evt-valid', status: 'ACCEPTED' }),
        expect.objectContaining({
          event_id: 'evt-missing-session',
          status: 'INVALID',
          reason_code: 'SESSION_NOT_STARTED',
        }),
      ],
    });
  });

  it('redacts secrets before hashing and persistence', async () => {
    const secret = ['sk', 'live', '1234567890ABCDEF1234567890ABCDEF'].join('_');
    await invoke('post', '/sessions', {
      body: event({
        payload: {
          client_version: '1.0.0',
          initial_context: `token=${secret} user@example.com`,
        },
      }),
    });

    const row = db.prepare(`
      SELECT payload_json, status, redaction_metadata_json
      FROM agent_observation
      WHERE event_id = 'evt-start'
    `).get() as {
      payload_json: string;
      status: string;
      redaction_metadata_json: string;
    };

    expect(row.payload_json).not.toContain(secret);
    expect(row.payload_json).toContain('[REDACTED:');
    expect(row.status).toBe('REDACTED');
    expect(row.redaction_metadata_json).toContain('EMAIL');
  });

  it('normalizes identifiers before validation and persistence', async () => {
    await invoke('post', '/sessions', {
      body: event({
        event_id: '  evt-trimmed  ',
        adapter_name: '  codex  ',
        adapter_version: '  1.0.0  ',
        session_id: '  session-trimmed  ',
      }),
    });

    expect(response.status).toHaveBeenCalledWith(201);
    expect(
      db.prepare(`
        SELECT adapter_name, event_id, session_id
        FROM agent_observation
        WHERE event_id = 'evt-trimmed'
      `).get(),
    ).toEqual({
      adapter_name: 'codex',
      event_id: 'evt-trimmed',
      session_id: 'session-trimmed',
    });
  });

  it('returns 404 when listing observations for a missing session', async () => {
    await invoke('get', '/sessions/:id/observations', {
      params: { id: 'missing-session' },
    });

    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      reason_code: 'SESSION_NOT_STARTED',
    }));
  });

  it('creates promotion candidates on stop and exposes approve/reject review actions', async () => {
    await invoke('post', '/sessions', { body: event() });
    await invoke('post', '/observations:ingest', {
      body: {
        events: [
          event({
            event_id: 'evt-decision',
            event_type: 'TOOL_RESULT',
            sequence_no: 1,
            payload: {
              tool_name: 'exec_command',
              outcome: 'success',
              output: {
                decision: 'Keep agent capture hooks non-throwing.',
              },
            },
          }),
          event({
            event_id: 'evt-procedure',
            event_type: 'TOOL_RESULT',
            sequence_no: 2,
            payload: {
              tool_name: 'exec_command',
              outcome: 'success',
              output: {
                procedure: 'Verify release',
                steps: ['Run tests', 'Run lint'],
              },
            },
          }),
        ],
      },
    });
    await invoke('post', '/sessions/:id\\:stop', {
      params: { id: 'session-1' },
      body: event({
        event_id: 'evt-stop',
        event_type: 'STOP',
        sequence_no: 3,
        payload: { outcome: 'completed' },
      }),
    });

    response.json = vi.fn().mockReturnThis();
    await invoke('get', '/memory/promotion-candidates', {
      query: { session_id: 'session-1', status: 'pending' },
    });
    const candidates = (response.json as ReturnType<typeof vi.fn>).mock.calls[0]![0]
      .candidates as Array<{ id: string; category: string }>;
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toEqual(expect.objectContaining({
      merge_target_memory_id: null,
      merge_target_status: null,
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/memory/promotion-candidates/:candidateId\\:approve', {
      params: { candidateId: candidates.find(candidate => candidate.category === 'decision')!.id },
    });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      status: 'approved',
      memory_id: expect.any(String),
    }));

    response.json = vi.fn().mockReturnThis();
    await invoke('post', '/memory/promotion-candidates/:candidateId\\:reject', {
      params: { candidateId: candidates.find(candidate => candidate.category === 'procedure')!.id },
      body: { reason: 'too generic' },
    });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({
      status: 'rejected',
      memory_id: null,
      rejection_reason: 'too generic',
    }));
    expect(db.prepare(`
      SELECT COUNT(*) AS count FROM memory_item WHERE type IN ('semantic', 'procedural')
    `).get()).toEqual({ count: 1 });
  });
  describe('agent-bound API token', () => {
    async function withBoundApp(
      run: (call: (method: string, path: string, body?: unknown, bound?: string | { projectId: string }) => Promise<{ status: number; body: Record<string, unknown> }>) => Promise<void>,
    ) {
      const app = express();
      app.use(express.json());
      // programmatic-auth 미들웨어가 토큰 바인딩에서만 채우는 값을 테스트 헤더로 흉내 낸다.
      app.use((req, _res, next) => {
        const agentId = req.get('x-test-bound-agent');
        const projectId = req.get('x-test-bound-project') && decodeURIComponent(req.get('x-test-bound-project')!);
        if (agentId) req.programmaticAuth = { keyId: 'test', scopes: ['tools:invoke'], agentId };
        if (projectId) req.programmaticAuth = { keyId: 'test', scopes: ['tools:invoke'], projectId };
        next();
      });
      app.use('/api/v1/agent', router);
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>(resolve => server.once('listening', resolve));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      try {
        await run(async (method, path, body, bound = 'agent-a') => {
          const res = await fetch(`http://127.0.0.1:${port}/api/v1/agent${path}`, {
            method,
            headers: {
              'content-type': 'application/json',
              ...(typeof bound === 'object'
                ? { 'x-test-bound-project': encodeURIComponent(bound.projectId) }
                : bound ? { 'x-test-bound-agent': bound } : {}),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          const text = await res.text();
          return { status: res.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
        });
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
        });
      }
    }

    const ownedBy = (ownerId: string, sessionId: string, eventId: string) =>
      event({ session_id: sessionId, event_id: eventId, scope: { owner_id: ownerId, project_id: 'project-1' } });

    it('hides another owner session as not found and keeps it', async () => {
      await withBoundApp(async (call) => {
        expect((await call('POST', '/sessions', ownedBy('agent-b', 'session-b', 'evt-b'), '')).status).toBe(201);

        for (const [method, path] of [
          ['GET', '/sessions/session-b'],
          ['GET', '/sessions/session-b/observations'],
          ['GET', '/sessions/session-b/export'],
          ['DELETE', '/sessions/session-b'],
        ] as const) {
          const res = await call(method, path);
          expect(res.status, `${method} ${path}`).toBe(404);
          expect(res.body.reason_code).toBe('SESSION_NOT_STARTED');
        }
        expect((await call('GET', '/sessions/session-b', undefined, '')).status).toBe(200);
      });
    });

    it('lets the bound agent run its own session lifecycle', async () => {
      await withBoundApp(async (call) => {
        const start = event({ session_id: 'session-a', event_id: 'evt-a' });
        delete (start as { scope?: unknown }).scope;
        expect((await call('POST', '/sessions', start)).status).toBe(201);

        const own = await call('GET', '/sessions/session-a');
        expect(own.status).toBe(200);
        expect((own.body.session as { owner_id: string }).owner_id).toBe('agent-a');
        expect((await call('DELETE', '/sessions/session-a')).status).toBe(204);
      });
    });

    it('refuses an event or query naming another owner', async () => {
      await withBoundApp(async (call) => {
        expect((await call('POST', '/sessions', ownedBy('agent-b', 'session-x', 'evt-x'))).status).toBe(403);
        expect((await call('GET', '/sessions?owner_id=agent-b')).status).toBe(403);
        expect((await call('POST', '/personal:run', { user_message: 'hi', owner_id: 'agent-b' })).status).toBe(403);
      });
    });

    it('refuses appending events to another owner session', async () => {
      await withBoundApp(async (call) => {
        await call('POST', '/sessions', ownedBy('agent-b', 'session-b', 'evt-b'), '');
        const res = await call('POST', '/observations:ingest', {
          events: [event({
            session_id: 'session-b',
            event_id: 'evt-prompt',
            event_type: 'USER_PROMPT',
            sequence_no: 1,
            scope: undefined,
            payload: { prompt: 'hi' },
          })],
        });
        expect(res.status).toBe(404);
        const observations = await call('GET', '/sessions/session-b/observations', undefined, '');
        expect((observations.body.observations as unknown[])).toHaveLength(1);
      });
    });

    it('lists only the bound agent sessions', async () => {
      await withBoundApp(async (call) => {
        await call('POST', '/sessions', ownedBy('agent-b', 'session-b', 'evt-b'), '');
        await call('POST', '/sessions', ownedBy('agent-a', 'session-a', 'evt-a'), '');
        const res = await call('GET', '/sessions');
        expect(res.status).toBe(200);
        expect((res.body.sessions as Array<{ session: { id: string } }>).map(s => s.session.id)).toEqual(['session-a']);
        expect(res.body.aggregate).toBeUndefined();
      });
    });

    it('blocks endpoints that span all agents', async () => {
      await withBoundApp(async (call) => {
        for (const [method, path] of [
          ['GET', '/sessions/aggregate'],
          ['GET', '/operations/status'],
          ['GET', '/injections/metrics'],
          ['POST', '/transcripts/import'],
          ['GET', '/provenance?memory_id=m'],
          ['GET', '/memory/promotion-candidates'],
          ['POST', '/memory/promotion-candidates/c1:approve'],
          ['POST', '/retention:enforce'],
        ] as const) {
          expect((await call(method, path, method === 'POST' ? {} : undefined)).status, `${method} ${path}`).toBe(403);
        }
        expect((await call('GET', '/sessions/aggregate', undefined, '')).status).toBe(200);
      });
    });

    describe('project-bound API token', () => {
      const projectA = { projectId: 'project-a' };
      const inProject = (projectId: string, sessionId: string, eventId: string) =>
        event({ session_id: sessionId, event_id: eventId, scope: { project_id: projectId } });

      it('hides another project session as not found and keeps it', async () => {
        await withBoundApp(async (call) => {
          expect((await call('POST', '/sessions', inProject('project-b', 'session-b', 'evt-b'), '')).status).toBe(201);

          for (const [method, path] of [
            ['GET', '/sessions/session-b'],
            ['GET', '/sessions/session-b/observations'],
            ['GET', '/sessions/session-b/export'],
            ['DELETE', '/sessions/session-b'],
          ] as const) {
            const res = await call(method, path, undefined, projectA);
            expect(res.status, `${method} ${path}`).toBe(404);
            expect(res.body.reason_code).toBe('SESSION_NOT_STARTED');
          }
          expect((await call('GET', '/sessions/session-b', undefined, '')).status).toBe(200);
        });
      });

      it('lists only the bound project sessions and refuses another project_id', async () => {
        await withBoundApp(async (call) => {
          await call('POST', '/sessions', inProject('project-b', 'session-b', 'evt-b'), '');
          await call('POST', '/sessions', inProject('project-a', 'session-a', 'evt-a'), '');
          const res = await call('GET', '/sessions', undefined, projectA);
          expect(res.status).toBe(200);
          expect((res.body.sessions as Array<{ session: { id: string } }>).map(s => s.session.id)).toEqual(['session-a']);
          expect(res.body.aggregate).toBeUndefined();
          expect((await call('GET', '/sessions?project_id=project-b', undefined, projectA)).status).toBe(403);
          expect((await call('POST', '/sessions', inProject('project-b', 'session-x', 'evt-x'), projectA)).status).toBe(403);
        });
      });

      it('stores and matches a Hangul project_id in NFC whatever form the request uses (#2028)', async () => {
        await withBoundApp(async (call) => {
          const nfcProject = '프로젝트';
          // 토큰은 NFC, 요청은 NFD: 바인딩 비교보다 먼저 맞춰야 403 이 나지 않는다
          const bound = { projectId: nfcProject };
          const started = await call('POST', '/sessions', inProject(nfcProject.normalize('NFD'), 'session-k', 'evt-k'), bound);
          expect(started.status).toBe(201);
          const own = await call('GET', `/sessions?project_id=${encodeURIComponent(nfcProject.normalize('NFD'))}`, undefined, bound);
          expect(own.status).toBe(200);
          expect((own.body.sessions as Array<{ session: { id: string; project_id: string } }>).map((s) => s.session))
            .toEqual([expect.objectContaining({ id: 'session-k', project_id: nfcProject })]);
        });
      });

      it('pins a session started without a project to the bound project', async () => {
        await withBoundApp(async (call) => {
          // project 에만 묶인 토큰은 owner 를 고르지 못한다(도구와 같은 규칙). 세션 owner 는 비어 있다
          const claimed = event({ session_id: 'session-a', event_id: 'evt-a', scope: { owner_id: 'owner-1' } });
          const refused = await call('POST', '/sessions', claimed, projectA);
          expect(refused.status).toBe(403);
          expect(refused.body.message).toBe('owner_id cannot be set with an API token bound only to a project.');
          const start = event({ session_id: 'session-a', event_id: 'evt-a', scope: {} });
          expect((await call('POST', '/sessions', start, projectA)).status).toBe(201);
          const own = await call('GET', '/sessions/session-a', undefined, projectA);
          expect(own.status).toBe(200);
          expect((own.body.session as { project_id: string }).project_id).toBe('project-a');
          expect((own.body.session as { owner_id: string | null }).owner_id ?? null).toBeNull();
        });
      });

      it('blocks endpoints that span all projects', async () => {
        await withBoundApp(async (call) => {
          for (const [method, path] of [
            ['GET', '/sessions/aggregate'],
            ['GET', '/operations/status'],
            ['GET', '/injections/metrics'],
            ['POST', '/transcripts/import'],
            ['GET', '/provenance?memory_id=m'],
            ['GET', '/memory/promotion-candidates'],
            ['POST', '/memory/promotion-candidates/c1:approve'],
            ['POST', '/retention:enforce'],
          ] as const) {
            expect((await call(method, path, method === 'POST' ? {} : undefined, projectA)).status, `${method} ${path}`).toBe(403);
          }
        });
      });
    });
  });
});
