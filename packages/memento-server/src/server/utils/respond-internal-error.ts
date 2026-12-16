import { INTERNAL_ERROR_TEXT, logger } from '@memento/core';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import type { Response } from 'express';
import { z } from 'zod';
import { MEMORY_NOT_FOUND_JSON_RPC_CODE, mapToolExecutionErrorToJsonRpc } from './mcp-tool-call-error.js';

/** 호출자가 고칠 수 있다고 타입으로 알린 오류의 상태. 그 밖은 500 */
function statusFor(error: unknown): 400 | 404 | 500 {
  // dispatchTool 을 거친 오류는 이미 JSON-RPC 코드를 갖는다
  const code = error instanceof McpError ? error.code : mapToolExecutionErrorToJsonRpc(error)?.code;
  if (code === -32602) return 400;
  return code === MEMORY_NOT_FOUND_JSON_RPC_CODE ? 404 : 500;
}

/** 운영자 라우트의 catch 응답. 원인은 로그에 남기고, 호출자 오류만 문구를 돌려준다. */
export function respondInternalError(
  res: Response,
  logMessage: string,
  errorLabel: string,
  error: unknown,
  body: Record<string, unknown> = {},
): Response {
  const reason = error instanceof Error ? error.message : String(error);
  // dispatchTool 을 거친 오류는 원인이 message 가 아니라 data 에 있다
  logger.error(logMessage, {
    ...body,
    error: reason,
    ...(error instanceof McpError && error.data !== undefined ? { cause: error.data } : {}),
  });
  const status = statusFor(error);
  // ZodError 의 message 는 여러 줄 JSON 이라 한 줄로 정리한 문구를 쓴다
  let detail = reason;
  if (error instanceof z.ZodError) detail = mapToolExecutionErrorToJsonRpc(error)!.message;
  else if (error instanceof McpError && typeof error.data === 'string') detail = error.data;
  return res.status(status).json({
    ...body,
    error: errorLabel,
    message: status === 500 ? INTERNAL_ERROR_TEXT : detail,
  });
}

/** 운영자 라우트가 도구를 직접 부른 결과를 HTTP 응답으로 옮긴다 */
export function respondWithToolResult(res: Response, okMessage: string, resultText: string): Response {
  const data = JSON.parse(resultText) as { success?: boolean; error?: string; message?: string; details?: string };
  // 도구는 내부 실패의 사유 자리에 정해진 문구를 싣는다(clientSafeReason). 원인은 그때 로그에 남는다
  if (data.error && [data.message, data.details].includes(INTERNAL_ERROR_TEXT)) {
    const route = `${res.req.method} ${res.req.baseUrl}${res.req.route?.path ?? ''}`;
    logger.error('Admin tool call failed', { route, code: data.error });
    return res.status(500).json({ success: false, error: data.error, message: INTERNAL_ERROR_TEXT });
  }
  // success 칸 없이 error 만 오는 결과(입력 검증 실패)도 실패다
  if (data.success === false || data.error) {
    return res.status(400).json(data);
  }
  return res.json({ message: okMessage, ...data, timestamp: new Date().toISOString() });
}
