import {
  MemoryVersionConflictError,
  MEMORY_VERSION_CONFLICT,
  MEMORY_VERSION_CONFLICT_JSON_RPC_CODE,
  callerErrorKind,
} from '@memento/core';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

type JsonRpcErrorPayload = {
  code: number;
  message: string;
  data: unknown;
};

/** JSON-RPC message 는 한 줄짜리 짧은 설명이어야 하므로 길이를 제한한다. */
const MAX_REASON_LENGTH = 300;

/**
 * 이유를 JSON-RPC `message` 에 담는다 (#861).
 *
 * 대부분의 MCP 클라이언트(Claude Code 포함)는 error.message 만 사용자에게 보여주고
 * error.data 는 버린다. 이유를 data 에만 담으면 호출자는 "Invalid params" 한 줄만 보고
 * 무엇이 잘못됐는지 알 수 없다.
 */
function invalidParams(reason: string, data: unknown): JsonRpcErrorPayload {
  const oneLine = reason.replace(/\s+/g, ' ').trim();
  const clipped =
    oneLine.length > MAX_REASON_LENGTH ? `${oneLine.slice(0, MAX_REASON_LENGTH)}…` : oneLine;
  return {
    code: -32602,
    message: clipped ? `Invalid params: ${clipped}` : 'Invalid params',
    data
  };
}

/** dispatch 를 거쳐 JSON-RPC 코드를 갖게 된 오류 */
export class ToolDispatchError extends McpError {
  constructor(
    code: number,
    readonly protocolMessage: string,
    data?: unknown,
  ) {
    super(code, protocolMessage, data);
  }
}

/**
 * REST 와 운영자 라우트가 404 로 답할 오류인지 본다. JSON-RPC 코드는 잘못된 인자와 같은 -32602 라
 * (stdio SDK 가 -32002 를 -32602 로 바꾼다) 오류 종류로 가린다. dispatch 를 거친 오류는 원본이 cause 에 있다.
 */
export function isNotFoundError(error: unknown): boolean {
  if (callerErrorKind(error) === 'not_found') return true;
  return error instanceof ToolDispatchError && callerErrorKind(error.cause) === 'not_found';
}

/**
 * Maps tool execution errors to JSON-RPC client error payloads.
 * Returns null when the error should propagate to the outer handler.
 */
export function mapToolExecutionErrorToJsonRpc(error: unknown): JsonRpcErrorPayload | null {
  if (error instanceof z.ZodError) {
    const reason = error.issues
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return invalidParams(reason, error.flatten());
  }

  const kind = callerErrorKind(error);
  if (kind === 'invalid') {
    const { message } = error as Error;
    return invalidParams(message, message);
  }

  if (kind === 'not_found') {
    const { message } = error as Error;
    return { code: -32602, message, data: message };
  }

  if (error instanceof MemoryVersionConflictError) {
    return {
      code: MEMORY_VERSION_CONFLICT_JSON_RPC_CODE,
      message: error.message,
      data: {
        code: MEMORY_VERSION_CONFLICT,
        memory_id: error.memoryId,
        expected_version: error.expectedVersion,
        actual_version: error.actualVersion,
      },
    };
  }

  if (error instanceof Error && error.message.startsWith('Unknown tool:')) {
    return {
      code: -32601,
      message: 'Method not found',
      data: error.message
    };
  }

  return null;
}
