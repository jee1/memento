/** HTTP 본문의 깊이 검사. 상한과 훑기는 core 의 도구 인자 검사와 같은 것을 쓴다. */
import { AgentIntegrationError, exceedsJsonDepth, JSON_DEPTH_MESSAGE, logger } from '@memento/core';
import type { NextFunction, Request, Response } from 'express';

import { writeError } from '../routes/agent.routes.utils.js';

const AGENT_BATCH_INGEST_PATH = '/api/v1/agent/observations:ingest';

/** 묶음 ingest 는 처리기가 이벤트마다 깊이를 보고 건별로 답한다. 여기서는 events 를 뺀 봉투만 본다. */
function bodyToCheck(path: string, body: unknown): unknown {
  if (path !== AGENT_BATCH_INGEST_PATH || body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  const { events, ...envelope } = body as Record<string, unknown>;
  return Array.isArray(events) ? envelope : body;
}

/**
 * 파싱한 본문이 상한보다 깊으면 라우트에 닿기 전에 400 으로 거절한다.
 * 에이전트 API 는 에이전트 오류 형식(INVALID_PAYLOAD, 다시 보내지 않음)으로 답하고 경고 한 줄을 남긴다.
 */
export function rejectDeepJsonBody(req: Request, res: Response, next: NextFunction): void {
  // 라우팅은 대소문자를 가리지 않는다
  const path = req.path.toLowerCase();
  if (exceedsJsonDepth(bodyToCheck(path, req.body))) {
    if (path === '/api/v1/agent' || path.startsWith('/api/v1/agent/')) {
      logger.warn('Agent request refused for JSON nesting depth', { method: req.method, path: req.path });
      writeError(res, new AgentIntegrationError(JSON_DEPTH_MESSAGE, 'INVALID_PAYLOAD', 400, false));
      return;
    }
    next(Object.assign(new Error(JSON_DEPTH_MESSAGE), { status: 400, statusCode: 400, expose: true, type: 'entity.too.deep' }));
    return;
  }
  next();
}
