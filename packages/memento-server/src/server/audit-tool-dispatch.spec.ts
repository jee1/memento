import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  AuditCoverageError,
  AuditHashChainMigration,
  AuditHashChainService,
  AuditTransportExpansionMigration,
  AUDIT_MODE_ENV,
  MemoryVersionConflictError,
  mementoConfig,
  MEMORY_VERSION_CONFLICT_JSON_RPC_CODE,
  ToolScopeForbiddenError,
  type ServerServices,
} from '@memento/core';
import * as auditDispatch from './audit-tool-dispatch.js';

describe('tool dispatch audit', () => {
  let db: Database.Database;
  let originalAuditMode: string | undefined;

  beforeEach(async () => {
    originalAuditMode = process.env[AUDIT_MODE_ENV];
    delete process.env[AUDIT_MODE_ENV];
    db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AuditHashChainMigration().up(db);
    await new AuditTransportExpansionMigration().up(db);
  });

  afterEach(() => {
    if (originalAuditMode === undefined) delete process.env[AUDIT_MODE_ENV];
    else process.env[AUDIT_MODE_ENV] = originalAuditMode;
    db.close();
  });

  it('records metadata-only MCP tool dispatches without tool content', () => {
    const args = { owner_id: 'owner-1', memory_id: 'mem_1', content: 'must not be audited' };
    const context = { transport: 'mcp_stdio' as const, agentId: 'agent-1' };
    auditDispatch.assertToolAuditCoverage(db, 'remember', args, context);
    auditDispatch.recordToolAudit(db, 'remember', args, context, 'success');

    const [record] = new AuditHashChainService(db).list();
    expect(record).toMatchObject({
      action: 'write', auditVerdict: 'incomplete', coverageGap: 'actor_unverified',
      targetUri: 'memento://owner-1/memory/mem_1',
    });
    expect(JSON.stringify(record)).not.toContain('must not be audited');
  });

  it('fails closed before strict stdio deletion without a verified actor', () => {
    process.env[AUDIT_MODE_ENV] = 'strict';
    expect(() => auditDispatch.assertToolAuditCoverage(db, 'forget', {}, { transport: 'mcp_stdio' }))
      .toThrow(AuditCoverageError);
    expect(new AuditHashChainService(db).list()).toHaveLength(0);
  });

  it.each(['mcp_stdio', 'mcp_http', 'mcp_ws', 'rest'] as const)(
    'records tool-level audit metadata for %s',
    (transport) => {
      auditDispatch.recordToolAudit(
        db,
        'remember',
        { content: 'must not be audited' },
        { transport } as auditDispatch.ToolAuditContext,
        'success',
      );

      expect(new AuditHashChainService(db).list({ transport }).map((record) => record.toolOrEndpoint))
        .toEqual(['remember']);
    },
  );

  it('uses one concurrency limit around execution and audit recording', async () => {
    let active = 0;
    let maximumActive = 0;
    let callCount = 0;
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const dispatch = auditDispatch.createToolDispatcher({
      maxConcurrency: 1,
      execute: async () => {
        callCount += 1;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        if (callCount === 1) {
          markFirstStarted();
          await firstGate;
        }
        active -= 1;
        return { content: [] };
      },
    });
    const services = {} as ServerServices;

    const first = dispatch('remember', {}, db, services, { transport: 'mcp_stdio' });
    await firstStarted;
    const second = dispatch('remember', {}, db, services, { transport: 'rest' } as auditDispatch.ToolAuditContext);
    await Promise.resolve();

    expect(callCount).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(maximumActive).toBe(1);
    expect(new AuditHashChainService(db).list()).toHaveLength(2);
  });

  it('passes only the token binding to tools as boundAgentId (caller scope)', async () => {
    const seen: Array<{ agentId?: string; boundAgentId?: string }> = [];
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async (_name, _args, context) => {
        seen.push({ agentId: context.agentId, boundAgentId: context.boundAgentId });
        return { content: [] };
      },
    });
    const services = {} as ServerServices;

    await dispatch('pin', {}, db, services, { transport: 'mcp_http', agentId: 'from-header' });
    await dispatch('pin', {}, db, services, { transport: 'mcp_http', agentId: 'agent-a', boundAgentId: 'agent-a' });

    expect(seen).toEqual([
      { agentId: 'from-header', boundAgentId: undefined },
      { agentId: 'agent-a', boundAgentId: 'agent-a' },
    ]);
  });

  it.each([
    ['mcp_stdio', true], ['mcp_http', undefined], ['mcp_ws', undefined], ['rest', undefined],
  ] as const)('이 기계의 파일을 여는 호출자로 보는 것은 stdio 뿐이다: %s', async (transport, localFiles) => {
    let seen: unknown = 'not called';
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async (_name, _args, context) => {
        seen = context.localFiles;
        return { content: [] };
      },
    });
    await dispatch('recall', {}, db, {} as ServerServices, { transport });
    expect(seen).toBe(localFiles);
  });

  it.each([
    { scopes: ['tools:write'], boundAgentId: undefined, canRead: false },
    { scopes: ['tools:write'], boundAgentId: 'agent-a', canRead: false },
    { scopes: ['tools:read'], boundAgentId: undefined, canRead: true, tool: 'recall' },
    { scopes: ['tools:invoke'], boundAgentId: undefined, canRead: true },
    { scopes: ['tools:write', 'tools:read'], boundAgentId: 'agent-a', canRead: true },
    { scopes: undefined, boundAgentId: undefined, canRead: true },
    { scopes: [], boundAgentId: undefined, canRead: true },
  ] as const)('tells tools whether the caller scope may read memory text: $scopes bound=$boundAgentId', async ({ scopes, boundAgentId, canRead, ...rest }) => {
    const seen: Array<boolean | undefined> = [];
    const granularBefore = mementoConfig.granularToolScopesEnabled;
    Object.assign(mementoConfig, { granularToolScopesEnabled: true });
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async (_name, _args, context) => {
        seen.push(context.canReadMemories);
        return { content: [] };
      },
    });

    await dispatch('tool' in rest ? rest.tool : 'remember', {}, db, {} as ServerServices, {
      transport: 'mcp_http',
      ...(scopes ? { scopes: [...scopes] } : {}),
      ...(boundAgentId ? { agentId: boundAgentId, boundAgentId } : {}),
    } as auditDispatch.ToolAuditContext).finally(() => Object.assign(mementoConfig, { granularToolScopesEnabled: granularBefore }));

    expect(seen).toEqual([canRead]);
  });

  it('rejects mismatched camelCase ownerId and allows matching ownerId when boundAgentId is set', async () => {
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async () => ({ content: [] }),
    });
    const services = {} as ServerServices;

    await expect(
      dispatch('get_telemetry_summary', { ownerId: 'agent-a' }, db, services, {
        transport: 'mcp_http',
        agentId: 'agent-b',
        boundAgentId: 'agent-b',
      }),
    ).rejects.toThrow();

    await expect(
      dispatch('get_telemetry_summary', { ownerId: 'agent-b' }, db, services, {
        transport: 'mcp_http',
        agentId: 'agent-b',
        boundAgentId: 'agent-b',
      }),
    ).resolves.toEqual({ content: [] });
  });

  it('rejects mismatched nested context.owner_id when boundAgentId is set', async () => {
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async () => ({ content: [] }),
    });
    const services = {} as ServerServices;

    await expect(
      dispatch('get_telemetry_summary', { context: { owner_id: 'agent-a' } }, db, services, {
        transport: 'mcp_http',
        agentId: 'agent-b',
        boundAgentId: 'agent-b',
      }),
    ).rejects.toThrow();
  });

  it('rejects operator-only tools before execution when boundAgentId is set', async () => {
    let callCount = 0;
    const dispatch = auditDispatch.createToolDispatcher({
      execute: async () => {
        callCount += 1;
        return { content: [] };
      },
    });
    const services = {} as ServerServices;

    await expect(
      dispatch('introspection_heal', { dry_run: false }, db, services, {
        transport: 'mcp_http',
        agentId: 'agent-b',
        boundAgentId: 'agent-b',
        scopes: ['tools:invoke'],
      }),
    ).rejects.toThrow();
    expect(callCount).toBe(0);

    await expect(
      dispatch('introspection_heal', { dry_run: false }, db, services, {
        transport: 'mcp_http',
        scopes: ['tools:invoke'],
      }),
    ).resolves.toEqual({ content: [] });
    expect(callCount).toBe(1);
  });

  it('maps memory version conflict to JSON-RPC -32009 for HTTP 409 (#1093)', () => {
    const mapped = auditDispatch.mapToolDispatchError(
      MemoryVersionConflictError.forMemory('mem-cas-1', 1, 2),
    );

    expect(mapped.code).toBe(MEMORY_VERSION_CONFLICT_JSON_RPC_CODE);
    expect(mapped.protocolMessage).toMatch(/memory version conflict/);
    expect(mapped.data).toMatchObject({
      code: 'memory_version_conflict',
      memory_id: 'mem-cas-1',
      expected_version: 1,
      actual_version: 2,
    });
  });

  it('maps a token scope refusal from a tool to JSON-RPC -32003', () => {
    const mapped = auditDispatch.mapToolDispatchError(new ToolScopeForbiddenError('not for this token'));

    expect(mapped.code).toBe(-32003);
    expect(mapped.protocolMessage).toBe('not for this token');
    expect(auditDispatch.ToolScopeForbiddenError).toBe(ToolScopeForbiddenError);
  });

  it('answers a tool refusal for a project-only token with -32003 through the dispatcher', async () => {
    const dispatch = auditDispatch.createToolDispatcher({ maxConcurrency: 1 });

    const error = await dispatch(
      'remember',
      { type: 'core', key: 'k', value: 'v' },
      db,
      {} as ServerServices,
      { transport: 'mcp_http', scopes: ['tools:invoke'], boundProjectId: 'proj-1' } as auditDispatch.ToolAuditContext,
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: -32003 });
  });

  it('maps validation failures once and records the failed dispatch', async () => {
    const { z } = await import('zod');
    const dispatch = auditDispatch.createToolDispatcher({
      maxConcurrency: 1,
      execute: async () => z.object({ required: z.string() }).parse({}),
    });

    const error = await dispatch(
      'remember',
      {},
      db,
      {} as ServerServices,
      { transport: 'mcp_ws' } as auditDispatch.ToolAuditContext,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpError);
    // #861: 이유가 protocolMessage 에 들어가야 클라이언트가 그대로 보여준다.
    expect(error).toMatchObject({
      code: -32602,
      protocolMessage: expect.stringMatching(/^Invalid params: \S/),
    });
    expect(new AuditHashChainService(db).list()).toMatchObject([
      { transport: 'mcp_ws', toolOrEndpoint: 'remember', resultStatus: 'failure' },
    ]);
  });

  it('keeps strict unauthenticated WebSocket deletes fail-closed before execution', async () => {
    process.env[AUDIT_MODE_ENV] = 'strict';
    let executed = false;
    const dispatch = auditDispatch.createToolDispatcher({
      maxConcurrency: 1,
      execute: async () => {
        executed = true;
        return { content: [] };
      },
    });

    const error = await dispatch(
      'forget',
      {},
      db,
      {} as ServerServices,
      { transport: 'mcp_ws' } as auditDispatch.ToolAuditContext,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ code: -32603, protocolMessage: 'Internal error' });
    expect(executed).toBe(false);
    expect(new AuditHashChainService(db).list()).toHaveLength(0);
  });
});
