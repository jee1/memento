import {
  AuditHashChainService,
  assertAuditCoverage,
  createToolContext,
  executeTool,
  formatMementoResourceUri,
  getAuditMode,
  isStrictAuditAction,
  mementoConfig,
  type ApiScope,
  type AuditAction,
  type AuditTransport,
  type SearchCaller,
  type ServerServices,
  type ToolContext,
  type ToolResult,
  ToolInputValidationError,
} from '@memento/core';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type Database from 'better-sqlite3';
import { mapToolExecutionErrorToJsonRpc } from './utils/mcp-tool-call-error.js';
import { OWNER_FILTER_TOOLS } from './owner-filter-tools.js';
import { countToolCall, defaultConnectionForTransport, type UsageConnection } from './usage-recording.js';

const OPERATOR_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'introspection_heal',
  'cleanup_memory',
  'migrate_embeddings',
  'get_introspection_summary',
  'forgetting_stats',
  'performance_stats',
]);

export type ToolAuditContext = {
  transport: AuditTransport;
  actorId?: string | null;
  agentId?: string | null;
  /** API 토큰에 묶인 agent. 헤더로 주장한 agentId 와 달리 인자로 바꿀 수 없다. */
  boundAgentId?: string | null;
  /** API 토큰에 묶인 project. 헤더로 주장한 projectId 와 달리 인자로 바꿀 수 없다 (#1094). */
  boundProjectId?: string | null;
  projectId?: string | null;
  /** 검색 호출 주체 표시(X-Memento-Caller). 검색 telemetry 에만 쓰인다 (#1910). */
  caller?: SearchCaller;
  scopes?: readonly ApiScope[];
  /**
   * 사용 집계(#1768)용 연결 정보. 진입점이 채운다. 없으면 `transport` 에서 접속 방식을 짐작하고
   * 클라이언트는 unknown 으로 센다.
   */
  usage?: UsageConnection;
};

type ToolExecutor = (name: string, args: unknown, context: ToolContext) => Promise<ToolResult>;

type ToolDispatcher = (
  name: string,
  args: unknown,
  db: Database.Database,
  services: ServerServices,
  auditContext: ToolAuditContext,
) => Promise<ToolResult>;

class ToolDispatchError extends McpError {
  constructor(
    code: number,
    readonly protocolMessage: string,
    data?: unknown,
  ) {
    super(code, protocolMessage, data);
  }
}

export class ToolScopeForbiddenError extends McpError {
  constructor(message: string) {
    super(-32003, message, message);
    this.name = 'ToolScopeForbiddenError';
  }
}

class Semaphore {
  private available: number;
  private readonly waiting: Array<() => void> = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits < 1) throw new Error('maxConcurrency must be a positive integer');
    this.available = permits;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) {
      next();
      return;
    }
    this.available += 1;
  }
}

export function auditActionForTool(name: string): AuditAction {
  if (name === 'forget' || name === 'wipe_memory' || name.startsWith('remove_') || name.startsWith('delete_')) return 'delete';
  if (
    name === 'recall' || name === 'memory_injection' || name === 'export'
    || name.startsWith('get_') || name.startsWith('search_') || name.startsWith('list_')
  ) return 'read';
  return 'write';
}

export function assertToolScope(
  name: string,
  scopes?: readonly ApiScope[],
  boundAgentId?: string | null,
  boundProjectId?: string | null,
): void {
  if ((boundAgentId || boundProjectId) && OPERATOR_ONLY_TOOLS.has(name)) {
    throw new ToolScopeForbiddenError(`${name} is not available to agent- or project-bound API tokens`);
  }
  if (!scopes || scopes.length === 0) {
    return;
  }
  if (name === 'wipe_memory') {
    if (!scopes.includes('admin:destructive')) {
      throw new ToolScopeForbiddenError('wipe_memory requires admin:destructive scope');
    }
    return;
  }
  if (!mementoConfig.granularToolScopesEnabled) {
    return;
  }
  if (scopes.includes('tools:invoke')) {
    return;
  }
  const action = auditActionForTool(name);
  if (action === 'read') {
    if (!scopes.includes('tools:read')) {
      throw new ToolScopeForbiddenError(`scope ${scopes.join(',')} does not permit action read`);
    }
    return;
  }
  if (action === 'write' || action === 'delete') {
    if (!scopes.includes('tools:write')) {
      throw new ToolScopeForbiddenError(`scope ${scopes.join(',')} does not permit action ${action}`);
    }
    return;
  }
  throw new ToolScopeForbiddenError(`scope ${scopes.join(',')} does not permit action ${action}`);
}

/** 이 스코프가 recall 을 부를 수 있는가. 읽기 허용 규칙을 한 곳(assertToolScope)에서 가져온다 (#1920) */
export function scopesPermitRead(
  scopes?: readonly ApiScope[],
  boundAgentId?: string | null,
  boundProjectId?: string | null,
): boolean {
  try {
    assertToolScope('recall', scopes, boundAgentId, boundProjectId);
    return true;
  } catch (error) {
    if (error instanceof ToolScopeForbiddenError) return false;
    throw error;
  }
}

function stringArgument(args: unknown, key: string): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function targetUriFromArgs(args: unknown): string | null {
  const uri = stringArgument(args, 'target_uri') ?? stringArgument(args, 'uri');
  if (uri?.startsWith('memento://')) return uri;
  const memoryId = stringArgument(args, 'memory_id');
  return memoryId
    ? formatMementoResourceUri({ ownerId: stringArgument(args, 'owner_id'), kind: 'memory', id: memoryId })
    : null;
}

function coverageInput(name: string, args: unknown, context: ToolAuditContext) {
  return {
    actorId: context.actorId ?? null,
    ownerId: stringArgument(args, 'owner_id'),
    agentId: context.agentId ?? stringArgument(args, 'agent_id'),
    transport: context.transport,
    toolOrEndpoint: name,
    action: auditActionForTool(name),
    targetUri: targetUriFromArgs(args),
    resultStatus: 'success' as const,
    evidenceMode: 'metadata_only' as const,
    requestSeen: true,
    responseSeen: false,
    toolArgsState: 'omitted' as const,
    outputState: 'omitted' as const,
  };
}

function assertBoundAgentFields(record: Record<string, unknown>, boundAgentId: string): void {
  for (const key of ['owner_id', 'agent_id', 'ownerId', 'agentId']) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (values.some((v) => v !== boundAgentId)) {
      throw new ToolInputValidationError(`${key} must match the agent bound to this API token.`);
    }
  }
}

/**
 * 토큰에 묶인 agent 는 owner_id·agent_id 인자로 다른 agent 를 지정할 수 없고,
 * owner_id 를 비우면 자기 기억만 읽는다. 모든 transport 가 이 경계를 지난다.
 */
export function scopeArgsToBoundAgent(
  name: string,
  args: unknown,
  boundAgentId: string | null | undefined,
  boundProjectId?: string | null | undefined,
): unknown {
  if (!boundAgentId && (!boundProjectId || !mementoConfig.projectScopeEnabled)) {
    return args;
  }
  let result = args;
  const record = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};

  if (boundAgentId) {
    assertBoundAgentFields(record, boundAgentId);
    if (record.context && typeof record.context === 'object' && !Array.isArray(record.context)) {
      assertBoundAgentFields(record.context as Record<string, unknown>, boundAgentId);
    }
    if (OWNER_FILTER_TOOLS.has(name) && record.owner_id == null) {
      result = { ...record, owner_id: boundAgentId };
    }
  }

  if (boundProjectId && mementoConfig.projectScopeEnabled) {
    const current = (result && typeof result === 'object' && !Array.isArray(result)
      ? result
      : record) as Record<string, unknown>;

    const projectIdVal = current.project_id;
    if (projectIdVal !== undefined && projectIdVal !== null) {
      const values: unknown[] = Array.isArray(projectIdVal) ? projectIdVal : [projectIdVal];
      if (values.some((v) => v !== boundProjectId)) {
        throw new ToolInputValidationError('project_id must match the project bound to this API token.');
      }
    }

    if (current.project_id == null) {
      result = { ...current, project_id: boundProjectId };
    }
  }

  return result;
}

/** Validates strict-mode audit prerequisites before a tool can mutate state. */
export function assertToolAuditCoverage(
  db: Database.Database,
  name: string,
  args: unknown,
  context: ToolAuditContext,
): void {
  const input = coverageInput(name, args, context);
  assertAuditCoverage(input);
  if (getAuditMode() === 'strict' && isStrictAuditAction(input.action)) {
    db.prepare('SELECT 1 FROM audit_log LIMIT 1').get();
  }
}

/** Records dispatch metadata only; raw tool arguments and outputs never enter the audit chain. */
export function recordToolAudit(
  db: Database.Database,
  name: string,
  args: unknown,
  context: ToolAuditContext,
  resultStatus: 'success' | 'failure',
): void {
  const input = coverageInput(name, args, context);
  try {
    new AuditHashChainService(db).append({ ...input, resultStatus, responseSeen: true });
  } catch (error) {
    if (getAuditMode() === 'strict' && isStrictAuditAction(input.action)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[memento-audit] failed to append tool dispatch record: ${message}\n`);
  }
}

export function mapToolDispatchError(error: unknown): ToolDispatchError {
  if (error instanceof ToolDispatchError) return error;
  if (error instanceof ToolScopeForbiddenError) {
    return new ToolDispatchError(-32003, error.message, error.message);
  }
  if (error instanceof McpError) {
    const prefix = `MCP error ${error.code}: `;
    const protocolMessage = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
    return new ToolDispatchError(error.code, protocolMessage, error.data);
  }
  const mapped = mapToolExecutionErrorToJsonRpc(error);
  if (mapped) return new ToolDispatchError(mapped.code, mapped.message, mapped.data);
  return new ToolDispatchError(
    ErrorCode.InternalError,
    'Internal error',
    error instanceof Error ? error.message : String(error),
  );
}

export function createToolDispatcher(options: {
  maxConcurrency?: number;
  execute?: ToolExecutor;
} = {}): ToolDispatcher {
  const limiter = new Semaphore(options.maxConcurrency ?? 20);

  const dispatch: ToolDispatcher = async (name, rawArgs, db, services, auditContext) => {
    await limiter.acquire();
    let executionStarted = false;
    let args = rawArgs;
    try {
      args = scopeArgsToBoundAgent(name, rawArgs, auditContext.boundAgentId, auditContext.boundProjectId);
      assertToolAuditCoverage(db, name, args, auditContext);
      executionStarted = true;
      assertToolScope(name, auditContext.scopes, auditContext.boundAgentId, auditContext.boundProjectId);
      const context = createToolContext({
        db,
        services,
        ...(auditContext.agentId ? { agentId: auditContext.agentId } : {}),
        ...(auditContext.boundAgentId ? { boundAgentId: auditContext.boundAgentId } : {}),
        ...(auditContext.boundProjectId ? { boundProjectId: auditContext.boundProjectId } : {}),
        ...(auditContext.projectId ? { projectId: auditContext.projectId } : {}),
        ...(auditContext.caller ? { caller: auditContext.caller } : {}),
        canReadMemories: scopesPermitRead(auditContext.scopes, auditContext.boundAgentId, auditContext.boundProjectId),
      });
      const result = await (options.execute ?? executeTool)(name, args, context);
      recordToolAudit(db, name, args, auditContext, 'success');
      return result;
    } catch (error) {
      if (executionStarted) {
        try {
          recordToolAudit(db, name, args, auditContext, 'failure');
        } catch (auditError) {
          throw mapToolDispatchError(auditError);
        }
      }
      throw mapToolDispatchError(error);
    } finally {
      limiter.release();
    }
  };

  // 사용 집계(#1768)는 안쪽 try/catch/finally 바깥에서 센다. executionStarted 가 true 가 되기 전에 던지는
  // 오류(토큰 묶임 위반, 감사 coverage 실패)도 결과로 잡으려는 것이다.
  return async (name, rawArgs, db, services, auditContext) => {
    const connection = auditContext.usage ?? defaultConnectionForTransport(auditContext.transport);
    let result: Awaited<ReturnType<ToolDispatcher>>;
    try {
      result = await dispatch(name, rawArgs, db, services, auditContext);
    } catch (error) {
      countToolCall(db, connection, name, errorCodeOf(error));
      throw error;
    }
    // 성공은 try 밖에서 센다: 세는 코드가 던져도 같은 호출이 실패로 한 번 더 세이지 않는다.
    countToolCall(db, connection, name, 0);
    return result;
  };
}

/** mapToolDispatchError 가 던지는 오류의 JSON-RPC 코드. 그 밖의 오류는 -1 로 센다. */
function errorCodeOf(error: unknown): number {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : -1;
}

/** Shared tool execution boundary for stdio, HTTP MCP, WebSocket, and REST. */
export const dispatchTool = createToolDispatcher();
