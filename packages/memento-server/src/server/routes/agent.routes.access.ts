import { AgentIntegrationError, type AgentSession, type ToolAccess } from '@memento/core';
import type { Request, RequestHandler } from 'express';
import { memoryResourceDenial, scopeAccessDenial } from '../audit-tool-dispatch.js';
import { sessionDto } from './agent.routes.dto.js';
import { operatorOnly, projectTokenOwnerArgument, refuseOwnerSessionWrite } from './agent.routes.bound-agent.js';
import { writeError } from './agent.routes.utils.js';

/**
 * /api/v1/agent 라우트마다 읽기/쓰기 접근을 선언하고, MCP 도구와 같은 스코프 규칙(선언 표)으로 검사한다.
 * 라우트를 더할 때 선언을 빠뜨리면 agent.routes.access.spec.ts 가 실패한다.
 */
const declarations = new WeakSet<RequestHandler>();

export function requireAccess(access: ToolAccess): RequestHandler {
  const handler: RequestHandler = (req, res, next) => {
    const denial = scopeAccessDenial(access, req.programmaticAuth?.scopes);
    if (denial) return void writeError(res, new AgentIntegrationError(denial, 'AUTH_FAILED', 403));
    // 쓰기는 도구와 같은 규칙이다: project 에만 묶인 토큰은 owner 를 고르지 못한다
    const ownerKey = access.writes || access.deletes ? projectTokenOwnerArgument(req) : null;
    if (ownerKey) {
      const message = `${ownerKey} cannot be set with an API token bound only to a project.`;
      return void writeError(res, new AgentIntegrationError(message, 'AUTH_FAILED', 403));
    }
    // 운영자 경로는 묶인 토큰에 operatorOnly 가 403 을 낸다. 예전 세션 409 가 그보다 먼저 나가지 않게 건너뛴다
    if (isOperatorRoute(req)) return void next();
    try {
      refuseOwnerSessionWrite(req, access);
    } catch (error) {
      return void writeError(res, error);
    }
    next();
  };
  declarations.add(handler);
  return handler;
}

function isOperatorRoute(req: Request): boolean {
  const stack = (req.route as { stack?: Array<{ handle: unknown }> } | undefined)?.stack ?? [];
  return stack.some((layer) => layer.handle === operatorOnly);
}

export function isAccessDeclaration(handler: unknown): boolean {
  return typeof handler === 'function' && declarations.has(handler as RequestHandler);
}

/** 쓰기 라우트가 응답에 기억 본문(주입 글)을 실어도 되는가. 읽기 스코프가 없으면 본문을 빼고 돌려준다. */
export function callerCanReadMemories(req: Request): boolean {
  return memoryResourceDenial(req.programmaticAuth?.scopes) === null;
}

/** 읽기 스코프가 없으면 쓰기 응답의 세션 블록은 id 와 상태만 준다(owner, project, 요약 id 같은 저장된 메타데이터는 읽기다). */
export function sessionForCaller(req: Request, session: AgentSession): Record<string, unknown> {
  return callerCanReadMemories(req) ? sessionDto(session) : { id: session.id, status: session.status };
}

/** 주입을 읽기 스코프 때문에 뺐을 때 응답에 남기는 표시. 「기억이 없어서」와 구분된다. */
export function injectionWithheld(req: Request): { injection_withheld?: 'read_scope' } {
  return callerCanReadMemories(req) ? {} : { injection_withheld: 'read_scope' };
}
