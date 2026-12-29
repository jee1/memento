import {
  AuditHashChainService,
  assertAuditCoverage,
  boundOwnerArgumentMismatch,
  pinnedBoundValue,
  callerRecordOwnerId,
  createToolContext,
  executeTool,
  flattenNestedToolFilters,
  formatMementoResourceUri,
  getAuditMode,
  isStrictAuditAction,
  mementoConfig,
  parseMementoResourceUri,
  projectWriteBinding,
  toNfcInput,
  toolAccess,
  type ApiScope,
  type ToolAccess,
  type AuditAction,
  type AuditTransport,
  type SearchCaller,
  type ServerServices,
  type ToolContext,
  type ToolResult,
  ToolInputValidationError,
  ToolScopeForbiddenError,
  INTERNAL_ERROR_TEXT,
  logger,
} from '@memento/core';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type Database from 'better-sqlite3';
import { searchCallerOf } from './utils/search-caller.js';
import { ToolDispatchError, mapToolExecutionErrorToJsonRpc } from './utils/mcp-tool-call-error.js';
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
  /** 검색 호출 주체 표시(X-Memento-Caller). 검색 telemetry 에 남고(#1910), hook 이면 recall 이 첨부 글을 뺀다(#1937). */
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

export { ToolScopeForbiddenError };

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
  const access = toolAccess(name);
  if (access.deletes) return 'delete';
  return access.writes ? 'write' : 'read';
}

/** 기억 본문을 돌려주는 도구 밖 경로(MCP 자원, 앵커 맵 구독)는 recall 의 선언을 그대로 따른다. */
const MEMORY_RESOURCE_ACCESS: ToolAccess = toolAccess('recall');

/**
 * 스코프가 이 접근을 허용하지 않으면 거부 문구를, 허용하면 null 을 돌려준다.
 * 읽는 도구는 tools:read, 쓰거나 지우는 도구는 tools:write, 둘 다 하는 도구는 둘 다 필요하다. tools:invoke 는 모두 허용.
 */
function accessDenial(access: ToolAccess, scopes: readonly ApiScope[]): string | null {
  if (!mementoConfig.granularToolScopesEnabled || scopes.includes('tools:invoke')) return null;
  const missing: string[] = [];
  if (access.reads && !scopes.includes('tools:read')) missing.push('read');
  if ((access.writes || access.deletes) && !scopes.includes('tools:write')) missing.push(access.deletes ? 'delete' : 'write');
  return missing.length === 0 ? null : `scope ${scopes.join(',')} does not permit action ${missing.join(' and ')}`;
}

/** 스코프가 이 도구를 막는 까닭. 허용이면 null (#1920 이 읽기 가능 여부를 예외 없이 알려고 나눴다) */
function toolScopeDenial(
  name: string,
  scopes?: readonly ApiScope[],
  boundAgentId?: string | null,
  boundProjectId?: string | null,
): string | null {
  if ((boundAgentId || boundProjectId) && OPERATOR_ONLY_TOOLS.has(name)) {
    return `${name} is not available to agent- or project-bound API tokens`;
  }
  if (!scopes || scopes.length === 0) return null;
  if (name === 'wipe_memory') {
    return scopes.includes('admin:destructive') ? null : 'wipe_memory requires admin:destructive scope';
  }
  return accessDenial(toolAccess(name), scopes);
}

export function assertToolScope(
  name: string,
  scopes?: readonly ApiScope[],
  boundAgentId?: string | null,
  boundProjectId?: string | null,
): void {
  const denial = toolScopeDenial(name, scopes, boundAgentId, boundProjectId);
  if (denial) throw new ToolScopeForbiddenError(denial);
}

/** 이 스코프가 기억 본문을 읽을 수 있는가(ToolContext.canReadMemories). recall 과 같은 규칙이다 (#1920) */
function scopesPermitRead(
  scopes?: readonly ApiScope[],
  boundAgentId?: string | null,
  boundProjectId?: string | null,
): boolean {
  return toolScopeDenial('recall', scopes, boundAgentId, boundProjectId) === null;
}

/** 도구 밖 경로가 선언한 접근을 스코프가 허용하는가. 스코프가 없는 연결(stdio, 토큰 없는 로컬)은 지금처럼 허용한다. */
export function scopeAccessDenial(access: ToolAccess, scopes?: readonly ApiScope[]): string | null {
  if (!scopes || scopes.length === 0) return null;
  return accessDenial(access, scopes);
}

/** 도구 밖 경로로 기억을 읽을 수 있는가. */
export function memoryResourceDenial(scopes?: readonly ApiScope[]): string | null {
  return scopeAccessDenial(MEMORY_RESOURCE_ACCESS, scopes);
}

function stringArgument(args: unknown, key: string): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * 감사 행의 target_uri. owner 칸은 그 행의 owner_id 칸과 같은 값(callerRecordOwnerId)이다.
 * 묶인 호출이 준 URI 는 종류와 id 만 쓰고 owner 는 기록하는 owner 로 바꾼다. 묶이지 않은 호출의 URI 는 그대로 둔다.
 */
export function auditTargetUri(
  scope: { boundAgentId?: string | null; boundProjectId?: string | null },
  ownerId: string | null,
  uri: unknown,
  memoryId: string | null,
): string | null {
  if (typeof uri === 'string' && uri.startsWith('memento://')) {
    if (!scope.boundAgentId && !projectWriteBinding(scope.boundProjectId)) return uri;
    try {
      const { kind, id } = parseMementoResourceUri(uri);
      return formatMementoResourceUri({ ownerId, kind, id });
    } catch {
      return null;
    }
  }
  return memoryId ? formatMementoResourceUri({ ownerId, kind: 'memory', id: memoryId }) : null;
}

function coverageInput(name: string, args: unknown, context: ToolAuditContext) {
  const ownerId = callerRecordOwnerId(context, undefined, stringArgument(args, 'owner_id'));
  return {
    actorId: context.actorId ?? null,
    ownerId,
    agentId: callerRecordOwnerId(context, undefined, context.agentId ?? stringArgument(args, 'agent_id')),
    transport: context.transport,
    toolOrEndpoint: name,
    action: auditActionForTool(name),
    targetUri: auditTargetUri(
      context,
      ownerId,
      stringArgument(args, 'target_uri') ?? stringArgument(args, 'uri'),
      stringArgument(args, 'memory_id'),
    ),
    resultStatus: 'success' as const,
    evidenceMode: 'metadata_only' as const,
    requestSeen: true,
    responseSeen: false,
    toolArgsState: 'omitted' as const,
    outputState: 'omitted' as const,
  };
}

/**
 * 토큰에 묶인 agent 는 owner_id·agent_id 인자로 다른 agent 를 지정할 수 없고,
 * owner_id 를 비우면 자기 기억만 읽는다. project 에만 묶인 토큰은 쓰는 도구에서 owner 를 고를 수 없다.
 * 모든 transport 가 이 경계를 지난다.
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

  const access = toolAccess(name);
  const mismatch = boundOwnerArgumentMismatch({ boundAgentId, boundProjectId }, record, access.writes || access.deletes);
  if (mismatch) {
    throw new ToolInputValidationError(
      boundAgentId
        ? `${mismatch} must match the agent bound to this API token.`
        : `${mismatch} cannot be set with an API token bound only to a project.`,
    );
  }

  // 검사를 지난 owner_id 는 꼴과 무관하게 묶인 agent 하나로 덮어쓴다
  if (boundAgentId && OWNER_FILTER_TOOLS.has(name)) {
    result = { ...record, owner_id: boundAgentId };
  }

  if (boundProjectId && mementoConfig.projectScopeEnabled) {
    const current = (result && typeof result === 'object' && !Array.isArray(result)
      ? result
      : record) as Record<string, unknown>;

    const projectId = pinnedBoundValue(current.project_id, boundProjectId);
    if (projectId === undefined) {
      throw new ToolInputValidationError('project_id must match the project bound to this API token.');
    }
    result = { ...current, project_id: projectId };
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

export function mapToolDispatchError(error: unknown, toolName?: string): ToolDispatchError {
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
  if (mapped) {
    const dispatched = new ToolDispatchError(mapped.code, mapped.message, mapped.data);
    Object.defineProperty(dispatched, 'cause', { value: error, enumerable: false });
    return dispatched;
  }
  logger.error('Tool dispatch failed', {
    tool: toolName,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  return new ToolDispatchError(ErrorCode.InternalError, 'Internal error', INTERNAL_ERROR_TEXT);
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
      // 검사는 처리기가 받을 꼴(filters 를 펼치고 NFC 로 맞춘 인자)을 본다. executeTool 이 다시 해도 같다
      args = scopeArgsToBoundAgent(name, toNfcInput(flattenNestedToolFilters(rawArgs)), auditContext.boundAgentId, auditContext.boundProjectId);
      assertToolAuditCoverage(db, name, args, auditContext);
      executionStarted = true;
      assertToolScope(name, auditContext.scopes, auditContext.boundAgentId, auditContext.boundProjectId);
      // 묶인 토큰이 더한 owner, project 인자가 섞이지 않게 보낸 그대로를 본다
      const caller = searchCallerOf(name, rawArgs, auditContext);
      const context = createToolContext({
        db,
        services,
        ...(auditContext.agentId ? { agentId: auditContext.agentId } : {}),
        ...(auditContext.boundAgentId ? { boundAgentId: auditContext.boundAgentId } : {}),
        ...(auditContext.boundProjectId ? { boundProjectId: auditContext.boundProjectId } : {}),
        ...(auditContext.projectId ? { projectId: auditContext.projectId } : {}),
        ...(caller ? { caller } : {}),
        canReadMemories: scopesPermitRead(auditContext.scopes, auditContext.boundAgentId, auditContext.boundProjectId),
        ...(auditContext.transport === 'mcp_stdio' ? { localFiles: true } : {}),
      });
      const result = await (options.execute ?? executeTool)(name, args, context);
      recordToolAudit(db, name, args, auditContext, 'success');
      return result;
    } catch (error) {
      if (executionStarted) {
        try {
          recordToolAudit(db, name, args, auditContext, 'failure');
        } catch (auditError) {
          throw mapToolDispatchError(auditError, name);
        }
      }
      throw mapToolDispatchError(error, name);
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
