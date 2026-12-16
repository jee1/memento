/** HTTP 본문의 깊이 검사. 상한과 훑기는 core 의 도구 인자 검사와 같은 것을 쓴다. */
import { AgentIntegrationError, exceedsJsonDepth, JSON_DEPTH_MESSAGE } from '@memento/core';
import type { NextFunction, Request, Response } from 'express';

import { writeError } from '../routes/agent.routes.utils.js';

/**
 * 파싱한 본문이 상한보다 깊으면 라우트에 닿기 전에 400 으로 거절한다.
 * 에이전트 API 는 에이전트 오류 형식(INVALID_PAYLOAD, 다시 보내지 않음)으로 답한다.
 */
export function rejectDeepJsonBody(req: Request, res: Response, next: NextFunction): void {
  if (exceedsJsonDepth(req.body)) {
    // 라우팅은 대소문자를 가리지 않는다
    const path = req.path.toLowerCase();
    if (path === '/api/v1/agent' || path.startsWith('/api/v1/agent/')) {
      writeError(res, new AgentIntegrationError(JSON_DEPTH_MESSAGE, 'INVALID_PAYLOAD', 400, false));
      return;
    }
    next(Object.assign(new Error(JSON_DEPTH_MESSAGE), { status: 400, statusCode: 400, expose: true, type: 'entity.too.deep' }));
    return;
  }
  next();
}
