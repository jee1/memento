import { logger, MemoryNotFoundError } from '@memento/core';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import type { Response } from 'express';
import { z } from 'zod';
import { mapToolExecutionErrorToJsonRpc } from './mcp-tool-call-error.js';

/** 호출자가 고칠 수 있다고 타입으로 알린 오류의 상태. 그 밖은 500 */
function statusFor(error: unknown): 400 | 404 | 500 {
  if (error instanceof MemoryNotFoundError) return 404;
  return mapToolExecutionErrorToJsonRpc(error)?.code === -32602 ? 400 : 500;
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
  const detail = error instanceof z.ZodError ? mapToolExecutionErrorToJsonRpc(error)!.message : reason;
  return res.status(status).json({
    ...body,
    error: errorLabel,
    message: status === 500 ? 'Internal Server Error' : detail,
  });
}

/** 도구가 예외를 잡아 결과로 돌려주는 내부 실패 코드. 사유가 message 나 details 에 담겨 온다 */
const INTERNAL_TOOL_ERRORS = new Set([
  'ADD_RELATION_FAILED',
  'EXTRACTION_FAILED',
  'REMOVE_RELATION_FAILED',
  'VISUALIZATION_FAILED',
  'QUERY_FAILED',
  'MIGRATION_FAILED',
  'INTROSPECTION_HEAL_FAILED',
]);

/** 운영자 라우트가 도구를 직접 부른 결과를 HTTP 응답으로 옮긴다 */
export function respondWithToolResult(res: Response, okMessage: string, resultText: string): Response {
  const data = JSON.parse(resultText) as { success?: boolean; error?: string; message?: string; details?: string };
  if (data.error && INTERNAL_TOOL_ERRORS.has(data.error)) {
    logger.error('Admin tool call failed', { code: data.error, error: data.details ?? data.message });
    return res.status(500).json({ success: false, error: data.error, message: 'Internal Server Error' });
  }
  // success 칸 없이 error 만 오는 결과(입력 검증 실패)도 실패다
  if (data.success === false || data.error) {
    return res.status(400).json(data);
  }
  return res.json({ message: okMessage, ...data, timestamp: new Date().toISOString() });
}
