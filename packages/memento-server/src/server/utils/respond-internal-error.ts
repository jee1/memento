import { logger, MemoryNotFoundError } from '@memento/core';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import type { Response } from 'express';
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
  return res.status(status).json({
    ...body,
    error: errorLabel,
    message: status === 500 ? 'Internal Server Error' : reason,
  });
}
