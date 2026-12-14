import { AgentIntegrationError, boundOwnerArgumentMismatch, callerRecordOwnerId, toNfc, type ToolAccess } from '@memento/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AgentRouterCtx } from './agent.routes.types.js';
import { writeError } from './agent.routes.utils.js';

/**
 * 토큰에 묶인 agent·project 는 /api/v1/agent 에서 자기 owner·project 의 세션·기억만 다룬다.
 * MCP 도구의 scopeArgsToBoundAgent·caller-scope 와 같은 경계이며, 바인딩 없는 토큰은 영향이 없다.
 * projectId 는 projectScopeEnabled 일 때만 programmatic-auth 가 채운다.
 */
type TokenBinding = { agentId?: string; projectId?: string };

function bindingOf(req: Request): TokenBinding | undefined {
  const agentId = req.programmaticAuth?.agentId;
  const projectId = req.programmaticAuth?.projectId;
  if (!agentId && !projectId) return undefined;
  return { ...(agentId ? { agentId } : {}), ...(projectId ? { projectId } : {}) };
}

/** 토큰 바인딩을 ToolContext 칸 이름으로. 묶이지 않은 토큰은 빈 객체다. */
export function toolBindingOf(req: Request): { boundAgentId?: string; boundProjectId?: string } {
  const binding = bindingOf(req);
  return {
    ...(binding?.agentId ? { boundAgentId: binding.agentId } : {}),
    ...(binding?.projectId ? { boundProjectId: binding.projectId } : {}),
  };
}

export function isBoundToken(req: Request): boolean {
  return bindingOf(req) !== undefined;
}

/**
 * 요청이 새 행에 적을 owner. 도구와 같은 규칙(caller-scope)이다: 묶인 agent, project 에만 묶이면 없음, 묶이지 않으면 요청 값.
 * 묶인 토큰이 고른 다른 owner 는 createBoundAgentScope 와 requireAccess 가 먼저 거절한다.
 */
export function recordOwnerOf<T>(req: Request, requested: T): T | string | undefined {
  const binding = bindingOf(req);
  if (!binding) return requested;
  return callerRecordOwnerId({ boundAgentId: binding.agentId, boundProjectId: binding.projectId }, undefined) ?? undefined;
}

/** project 에만 묶인 토큰이 쓰기 요청 본문(최상위, scope, 이벤트 scope)에 owner 를 넣었으면 그 키를 돌려준다. */
export function projectTokenOwnerArgument(req: Request): string | null {
  const binding = bindingOf(req);
  if (!binding?.projectId || binding.agentId || !isRecord(req.body)) return null;
  const events: unknown[] = Array.isArray(req.body.events) ? req.body.events : [];
  const targets = [req.body, req.body.scope, ...events.map((event) => (isRecord(event) ? event.scope : undefined))];
  for (const target of targets) {
    if (!isRecord(target)) continue;
    const key = boundOwnerArgumentMismatch({ boundProjectId: binding.projectId }, target, true);
    if (key) return key;
  }
  return null;
}

function forbidden(message: string): AgentIntegrationError {
  return new AgentIntegrationError(message, 'AUTH_FAILED', 403);
}

/** 남의 세션은 없는 세션과 같은 응답을 준다. */
function sessionNotFound(): AgentIntegrationError {
  return new AgentIntegrationError('Agent session not found', 'SESSION_NOT_STARTED', 404);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 필드가 있으면 바인딩 값과 같아야 하고, 없으면 바인딩 값으로 채운다. */
function pinField(target: Record<string, unknown>, keys: readonly [string, ...string[]], bound: string, what: string): void {
  let present = false;
  for (const key of keys) {
    const value = target[key];
    if (value === undefined || value === null) continue;
    present = true;
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (values.some((v) => v !== bound)) {
      throw forbidden(`${keys[0]} must match the ${what} bound to this API token.`);
    }
  }
  if (!present) target[keys[0]] = bound;
}

function pinBinding(
  target: Record<string, unknown>,
  binding: TokenBinding,
  keys: { owner: readonly [string, ...string[]]; project: readonly [string, ...string[]] },
): void {
  if (binding.agentId) pinField(target, keys.owner, binding.agentId, 'agent');
  if (binding.projectId) pinField(target, keys.project, binding.projectId, 'project');
}

function pinEventScope(event: unknown, binding: TokenBinding): void {
  if (!isRecord(event)) return;
  const scope = isRecord(event.scope) ? event.scope : {};
  pinBinding(scope, binding, { owner: ['owner_id'], project: ['project_id'] });
  event.scope = scope;
}

/**
 * 세션이 토큰 바인딩 소유인지 본다. 남의 세션은 404 가 먼저다(409 로 세션 있음을 드러내지 않는다).
 * id 는 핸들러처럼 trim 해서 찾는다.
 * 돌려주는 값: project 에만 묶인 토큰이 owner 가 있는 세션(업그레이드 전에 owner 를 주고 시작한 것)을 가리키는가.
 * 그런 세션에 쓰면 그 owner 를 이어 받는 기록(telemetry 등)이 생겨, 쓰기 라우트는 refuseOwnerSessionWrite 가 막는다.
 */
function assertSessionOwned(ctx: AgentRouterCtx, sessionId: unknown, binding: TokenBinding): boolean {
  if (typeof sessionId !== 'string' || !ctx.service) return false;
  const session = ctx.service.getSession(sessionId.trim());
  if (!session) return false;
  if (binding.agentId && session.ownerId !== binding.agentId) throw sessionNotFound();
  if (binding.projectId && session.projectId !== binding.projectId) throw sessionNotFound();
  return Boolean(binding.projectId && !binding.agentId && session.ownerId !== null);
}

const ownerSessionRequests = new WeakSet<Request>();
const routeAccess = new WeakMap<Request, ToolAccess>();

/**
 * 라우트의 접근 선언(requireAccess)이 부른다. 읽기와 지우기는 owner 가 있는 세션에도 되고, 쓰기만 ingest 의
 * identity 불일치와 같은 409 다. 쓰기 여부는 메서드가 아니라 선언으로 본다(POST 인 읽기 라우트가 있다).
 */
export function refuseOwnerSessionWrite(req: Request, access: ToolAccess): void {
  routeAccess.set(req, access);
  if (ownerSessionRequests.has(req) && access.writes && !access.deletes) {
    throw new AgentIntegrationError('Agent event identity does not match the existing session', 'INVALID_SESSION_STATE', 409);
  }
}

const PROJECT_KEYS = ['project_id', 'projectId'] as const;

function nfcProjectFields(target: Record<string, unknown>): void {
  for (const key of PROJECT_KEYS) {
    const value = target[key];
    if (typeof value === 'string') target[key] = toNfc(value);
  }
}

/**
 * 요청의 project_id 를 NFC 로 맞춘다. 도구 입력과 토큰의 project_id 처럼 맞춰야 저장된 행(마이그레이션 080 이
 * NFC 로 고쳐 씀)과 세션, 기억 필터가 같은 값으로 비교된다 (#2028). 토큰 바인딩 비교보다 먼저 돈다.
 */
export function nfcAgentProjectIds(req: Request, _res: Response, next: NextFunction): void {
  if (isRecord(req.query) && PROJECT_KEYS.some((key) => typeof req.query[key] === 'string')) {
    const query = { ...req.query } as Record<string, unknown>;
    nfcProjectFields(query);
    Object.defineProperty(req, 'query', { value: query, configurable: true, writable: true });
  }
  if (isRecord(req.body)) {
    nfcProjectFields(req.body);
    if (isRecord(req.body.scope)) nfcProjectFields(req.body.scope);
    if (Array.isArray(req.body.events)) {
      for (const event of req.body.events) if (isRecord(event) && isRecord(event.scope)) nfcProjectFields(event.scope);
    }
  }
  next();
}

/** 요청의 owner·project 인자와 본문이 가리키는 세션을 토큰 바인딩으로 묶는다. */
export function createBoundAgentScope(ctx: AgentRouterCtx): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const binding = bindingOf(req);
    if (!binding) return next();
    try {
      if (isRecord(req.query)) {
        const query = { ...req.query } as Record<string, unknown>;
        pinBinding(query, binding, { owner: ['owner_id'], project: ['project_id'] });
        // Express 5 의 req.query 는 getter 라 재정의해야 핸들러가 고정된 owner 를 읽는다.
        Object.defineProperty(req, 'query', { value: query, configurable: true, writable: true });
      }
      if (req.method !== 'GET' && req.method !== 'DELETE') {
        const body: Record<string, unknown> = isRecord(req.body) ? req.body : {};
        req.body = body;
        // 이벤트 envelope 는 owner 를 scope 에만 둔다(최상위 키를 더하면 스키마 검증에 걸린다).
        if ('event_type' in body) pinEventScope(body, binding);
        else pinBinding(body, binding, { owner: ['owner_id', 'ownerId'], project: ['project_id', 'projectId'] });
        if (assertSessionOwned(ctx, body.session_id ?? body.sessionId, binding)) ownerSessionRequests.add(req);
        if (Array.isArray(body.events)) {
          for (const event of body.events) {
            pinEventScope(event, binding);
            if (isRecord(event) && assertSessionOwned(ctx, event.session_id, binding)) ownerSessionRequests.add(req);
          }
        }
      }
      next();
    } catch (error) {
      writeError(res, error);
    }
  };
}

/** `/sessions/:id…` 경로의 세션이 토큰 바인딩 소유인지 확인한다 (router.param). */
/**
 * :id 세션이 토큰에 묶인 owner·project 의 것인지 확인한다. 라우트의 접근 선언 뒤에 둔다.
 * 스코프가 막는 요청이 세션 있음/없음에 따라 다른 답(404/403)을 받지 않게 스코프 검사가 먼저다.
 */
export function createBoundSessionCheck(ctx: AgentRouterCtx): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const binding = bindingOf(req);
    const sessionId = req.params.id;
    if (!binding || typeof sessionId !== 'string') return next();
    try {
      if (assertSessionOwned(ctx, sessionId, binding)) {
        ownerSessionRequests.add(req);
        const access = routeAccess.get(req);
        if (access) refuseOwnerSessionWrite(req, access);
      }
      next();
    } catch (error) {
      writeError(res, error);
    }
  };
}

/** 모든 owner·project 의 데이터를 집계·변경하는 운영 경로. 바인딩 토큰은 쓸 수 없다. */
export const operatorOnly: RequestHandler = (req, res, next) => {
  if (!isBoundToken(req)) return next();
  writeError(res, forbidden('This endpoint spans all agents and projects and is not available to a bound API token.'));
};
