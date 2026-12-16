import { mementoConfig, type ApiScope } from '@memento/core';
import type { NextFunction, Request, Response } from 'express';

import {
  hasAnyScope,
  hasScope,
  type ApiTokenRegistry,
} from '../auth/api-token-registry.js';
import { decodeProjectIdHeader } from '../utils/project-id-header.js';

declare global {
  namespace Express {
    interface Request {
      programmaticAuth?: {
        keyId: string;
        scopes: ApiScope[];
        agentId?: string;
        projectId?: string;
      };
    }
  }
}

type ProgrammaticAuthMiddlewareConfig = {
  registry: ApiTokenRegistry;
  requiredScope?: ApiScope | ApiScope[];
  anyOfScopes?: readonly ApiScope[];
  errorFormat?: 'legacy' | 'agent';
  /** 모든 owner 의 데이터를 다루는 운영 경로. agent 나 project 에 묶인 토큰은 403 */
  operatorOnly?: boolean;
};

function writeDisabledResponse(
  res: Response,
  format: ProgrammaticAuthMiddlewareConfig['errorFormat'],
): void {
  if (format === 'agent') {
    res.status(401).json({
      status: 401,
      reason_code: 'AUTH_FAILED',
      message: 'Programmatic API is disabled: no API tokens are configured.',
      retryable: false,
    });
    return;
  }
  res.status(401).json({
    error: 'Unauthorized',
    message: 'Programmatic API is disabled: configure MEMENTO_API_TOKENS.',
    timestamp: new Date().toISOString(),
  });
}

function writeUnauthorized(
  res: Response,
  format: ProgrammaticAuthMiddlewareConfig['errorFormat'],
): void {
  if (format === 'agent') {
    res.status(401).json({
      status: 401,
      reason_code: 'AUTH_FAILED',
      message: 'Programmatic routes require Authorization: Bearer <key> or X-API-Key.',
      retryable: false,
    });
    return;
  }
  res.status(401).json({
    error: 'Unauthorized',
    message: 'Programmatic routes require Authorization: Bearer <key> or X-API-Key.',
    timestamp: new Date().toISOString(),
  });
}

function writeForbidden(
  res: Response,
  requiredScope: ApiScope | ApiScope[] | readonly ApiScope[] | string,
  format: ProgrammaticAuthMiddlewareConfig['errorFormat'],
): void {
  const required = Array.isArray(requiredScope) ? requiredScope.join(', ') : requiredScope;
  if (format === 'agent') {
    res.status(403).json({
      status: 403,
      reason_code: 'FORBIDDEN',
      message: `Insufficient API token scope. Required: ${required}.`,
      retryable: false,
    });
    return;
  }
  res.status(403).json({
    error: 'Forbidden',
    message: `Insufficient API token scope. Required: ${required}.`,
    timestamp: new Date().toISOString(),
  });
}

function writeAgentMismatch(
  res: Response,
  format: ProgrammaticAuthMiddlewareConfig['errorFormat'],
): void {
  const message = 'X-Memento-Agent-Id does not match the agent bound to this API token.';
  if (format === 'agent') {
    res.status(403).json({
      status: 403,
      reason_code: 'AGENT_ID_MISMATCH',
      message,
      retryable: false,
    });
    return;
  }
  res.status(403).json({
    error: 'Forbidden',
    message,
    timestamp: new Date().toISOString(),
  });
}

function writeProjectMismatch(
  res: Response,
  format: ProgrammaticAuthMiddlewareConfig['errorFormat'],
): void {
  const message = 'X-Memento-Project-Id does not match the project bound to this API token.';
  if (format === 'agent') {
    res.status(403).json({
      status: 403,
      reason_code: 'PROJECT_ID_MISMATCH',
      message,
      retryable: false,
    });
    return;
  }
  res.status(403).json({
    error: 'Forbidden',
    message,
    timestamp: new Date().toISOString(),
  });
}

/** Client-claimed agent id: X-Memento-Agent-Id, then X-Agent-Id (#1258). */
function readAgentIdHeader(req: Request): string | null {
  for (const name of ['x-memento-agent-id', 'x-agent-id']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/** Client-claimed project id: X-Memento-Project-Id, then X-Project-Id (#1094). */
function readProjectIdHeader(req: Request): string | null {
  for (const name of ['x-memento-project-id', 'x-project-id']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value.trim() !== '') return decodeProjectIdHeader(value.trim());
  }
  return null;
}

function readBearerToken(req: Pick<Request, 'headers'>): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice(7).trim();
  return token === '' ? null : token;
}

function readApiKeyHeader(req: Pick<Request, 'headers'>): string | null {
  const apiKeyHeader = req.headers['x-api-key'];
  if (typeof apiKeyHeader !== 'string') {
    return null;
  }

  const value = apiKeyHeader.trim();
  return value === '' ? null : value;
}

/** Bearer 를 먼저, 실패하면 X-API-Key 로 토큰을 푼다. WebSocket 업그레이드 요청도 같은 규칙을 쓴다. */
export function resolveAuthenticatedToken(
  req: Pick<Request, 'headers'>,
  registry: ApiTokenRegistry,
): ReturnType<ApiTokenRegistry['resolveToken']> {
  const bearerToken = readBearerToken(req);
  if (bearerToken) {
    const resolved = registry.resolveToken(bearerToken);
    if (resolved) {
      return resolved;
    }
  }

  const apiKeyHeader = readApiKeyHeader(req);
  if (apiKeyHeader) {
    return registry.resolveToken(apiKeyHeader);
  }

  return null;
}

export function createProgrammaticAuthMiddleware(config: ProgrammaticAuthMiddlewareConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.registry.hasConfiguredTokens()) {
      writeDisabledResponse(res, config.errorFormat);
      return;
    }

    const hasCredential = readBearerToken(req) !== null || readApiKeyHeader(req) !== null;
    if (!hasCredential) {
      writeUnauthorized(res, config.errorFormat);
      return;
    }

    const resolved = resolveAuthenticatedToken(req, config.registry);
    if (!resolved) {
      writeUnauthorized(res, config.errorFormat);
      return;
    }

    // 토큰을 확인한 뒤의 거절(스코프, agent, project 불일치)도 감사 행이 토큰의 바인딩을 적도록 먼저 싣는다
    const boundProjectId = mementoConfig.projectScopeEnabled ? resolved.projectId : undefined;
    req.programmaticAuth = {
      keyId: resolved.id,
      scopes: [...resolved.scopes],
      ...(resolved.agentId ? { agentId: resolved.agentId } : {}),
      ...(boundProjectId ? { projectId: boundProjectId } : {}),
    };

    if (config.anyOfScopes && !hasAnyScope(resolved.scopes, config.anyOfScopes)) {
      writeForbidden(res, config.anyOfScopes, config.errorFormat);
      return;
    }

    if (config.requiredScope && !hasScope(resolved.scopes, config.requiredScope)) {
      writeForbidden(res, config.requiredScope, config.errorFormat);
      return;
    }

    const claimedAgentId = readAgentIdHeader(req);
    if (resolved.agentId && claimedAgentId !== null && claimedAgentId !== resolved.agentId) {
      writeAgentMismatch(res, config.errorFormat);
      return;
    }

    const claimedProjectId = readProjectIdHeader(req);
    if (mementoConfig.projectScopeEnabled && resolved.projectId && claimedProjectId !== null && claimedProjectId !== resolved.projectId) {
      writeProjectMismatch(res, config.errorFormat);
      return;
    }

    // 거절해도 신원은 남긴다: 감사 행이 헤더가 주장한 agent 대신 토큰의 바인딩을 적는다
    if (config.operatorOnly && (resolved.agentId || boundProjectId)) {
      res.status(403).json({
        error: 'Forbidden',
        message: 'This endpoint spans all agents and projects and is not available to a bound API token.',
        timestamp: new Date().toISOString(),
      });
      return;
    }
    next();
  };
}
