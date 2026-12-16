import { logger } from '../utils/logger.js';

/** 호출자가 고칠 수 있어 문구를 그대로 돌려주는 오류. 그 밖의 오류 문구는 응답에 싣지 않는다 */
const CALLER_ERRORS: Record<string, 'invalid' | 'not_found' | 'forbidden' | 'conflict'> = {
  ToolInputValidationError: 'invalid',
  AnchorError: 'invalid',
  ImmutableDataError: 'invalid',
  DuplicateRelationError: 'invalid',
  CyclicRelationError: 'invalid',
  MemoryNotFoundError: 'not_found',
  AnchorNotFoundError: 'not_found',
  ToolScopeForbiddenError: 'forbidden',
  MemoryVersionConflictError: 'conflict',
};

export const INTERNAL_ERROR_TEXT = 'Internal Server Error';

// 모듈이 두 번 실린 환경에서도 같게 판정하려고 name 으로 본다
export function callerErrorKind(error: unknown) {
  return error instanceof Error && Object.hasOwn(CALLER_ERRORS, error.name) ? CALLER_ERRORS[error.name] : undefined;
}

/** 결과에 실을 사유. 호출자 오류가 아니면 사유는 로그에만 남긴다 */
export function clientSafeReason(error: unknown, logMessage: string, context: Record<string, unknown> = {}): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (callerErrorKind(error)) return reason;
  logger.error(logMessage, { ...context, error: reason });
  return INTERNAL_ERROR_TEXT;
}
