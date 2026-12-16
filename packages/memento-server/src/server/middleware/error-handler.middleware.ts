/**
 * 공통 에러 핸들러 미들웨어
 * 하는 일: 공유 에러 계약(code/category/severity) 우선 사용, 메시지 파싱 fallback 최소화.
 * 연관: shared/types/error-types.ts (AppErrorContract), shared/interfaces/error-logging.interface.ts
 */

import { STATUS_CODES } from 'node:http';
import type { AppErrorContract,IErrorLoggingService } from '@memento/core';
import { ErrorCategory,ErrorSeverity,logger } from '@memento/core';
import type { NextFunction,Request,Response } from 'express';

/**
 * 에러 응답 인터페이스
 */
interface ErrorResponse {
  error: string;
  message: string;
  timestamp: string;
}

function isAppErrorContract(e: unknown): e is AppErrorContract & { message: string } {
  return typeof e === 'object' && e !== null && 'message' in e && typeof (e as AppErrorContract).message === 'string';
}

/** 에러 객체에서 severity/category 추출 (공유 계약 우선) */
function resolveSeverityAndCategory(
  error: unknown,
  req: Request
): { severity: ErrorSeverity; category: ErrorCategory } {
  let severity = ErrorSeverity.MEDIUM;
  let category = ErrorCategory.UNKNOWN;

  if (isAppErrorContract(error)) {
    if (error.severity != null) severity = error.severity as ErrorSeverity;
    if (error.category != null) {
      const cat = error.category;
      category = typeof cat === 'string' && Object.values(ErrorCategory).includes(cat as ErrorCategory)
        ? (cat as ErrorCategory)
        : ErrorCategory.UNKNOWN;
    }
  }
  const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const code = errObj?.code as string | undefined;
  const cat = errObj?.category as string | undefined;
  if (code || cat) {
    const codeUpper = (code ?? '').toUpperCase();
    if (codeUpper.includes('DATABASE') || cat === ErrorCategory.DATABASE) {
      severity = ErrorSeverity.HIGH;
      category = ErrorCategory.DATABASE;
    } else if (codeUpper.includes('VALIDATION') || cat === ErrorCategory.VALIDATION) {
      severity = ErrorSeverity.LOW;
      category = ErrorCategory.VALIDATION;
    } else if (cat === ErrorCategory.TOOL_EXECUTION || req.path?.toLowerCase().startsWith('/tools/')) {
      category = ErrorCategory.TOOL_EXECUTION;
    }
  }
  if (category === ErrorCategory.UNKNOWN && req.path?.toLowerCase().startsWith('/tools/')) {
    category = ErrorCategory.TOOL_EXECUTION;
  }
  return { severity, category };
}

/** 오류가 스스로 단 4xx, 5xx 상태. router 와 http-errors 는 status 를, 우리 오류는 statusCode 를 쓴다. */
function declaredStatus(error: unknown): number | null {
  const err = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  for (const value of [err?.statusCode, err?.status]) {
    if (typeof value === 'number' && value >= 400 && value < 600) return value;
  }
  return null;
}

/** 오류가 단 상태 또는 분류로 HTTP 상태 코드 결정 */
function resolveStatusCode(error: unknown, req: Request): number {
  const err = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const declared = declaredStatus(error);
  if (declared !== null) return declared;
  const { category } = resolveSeverityAndCategory(error, req);
  if (category === ErrorCategory.VALIDATION) return 400;
  if (category === ErrorCategory.AUTHENTICATION) return 401;
  if (category === ErrorCategory.UNKNOWN && err?.message) {
    const msg = String((err as { message?: string }).message ?? '');
    if (/not found|Not Found/i.test(msg)) return 404;
    if (/unauthorized|Unauthorized/i.test(msg)) return 401;
    if (/forbidden|Forbidden/i.test(msg)) return 403;
  }
  return 500;
}

/** 오류 객체가 4xx 를 직접 선언했거나 검증, 인증 분류인지 본다. */
function declaresClientError(error: unknown, req: Request): boolean {
  const declared = declaredStatus(error);
  if (declared !== null) return declared < 500;
  const { category } = resolveSeverityAndCategory(error, req);
  return category === ErrorCategory.VALIDATION || category === ErrorCategory.AUTHENTICATION;
}

/** 본문 파서의 JSON 오류. 파서 문구와 stack 에는 보낸 글 조각이 섞여 로그와 응답에 싣지 않는다. */
function handleBodyParseError(error: Record<string, unknown>, req: Request, res: Response): void {
  const length = typeof error.body === 'string' ? error.body.length : undefined;
  logger.warn('요청 본문 JSON 파싱 실패', { method: req.method, path: req.path, length });
  if (/^\/(mcp|messages)(\/|$)/i.test(req.path)) {
    res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const body: ErrorResponse = {
    error: 'Internal Server Error',
    message: 'Invalid JSON in request body',
    timestamp: new Date().toISOString()
  };
  res.status(400).json(body);
}

export function errorHandler(
  error: Error | unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const fields = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  if (fields?.type === 'entity.parse.failed') {
    handleBodyParseError(fields, req, res);
    return;
  }
  const errorMessage = error instanceof Error ? error.message : String(error);
  const errorStack = error instanceof Error ? error.stack : undefined;

  if (req.services?.errorLoggingService) {
    const errorLoggingService: IErrorLoggingService = req.services.errorLoggingService;
    const { severity, category } = resolveSeverityAndCategory(error, req);
    errorLoggingService.logError(
      error instanceof Error ? error : new Error(errorMessage),
      severity,
      category,
      {
        operation: req.method + ' ' + req.path,
        params: req.params,
        query: req.query
      }
    );
  } else {
    logger.error('Request error', {
      method: req.method,
      path: req.path,
      error: errorMessage,
      stack: errorStack
    });
  }

  const statusCode = resolveStatusCode(error, req);
  // 원인은 위에서 로그로 남긴다. 호출자가 고칠 내용이라고 오류가 직접 알린 4xx 만 문구를 돌려준다.
  // 문구를 보고 짐작한 상태 코드는 내부 오류일 수 있어 문구를 싣지 않는다.
  const errorResponse: ErrorResponse = {
    error: 'Internal Server Error',
    message: statusCode < 500 && declaresClientError(error, req)
      ? errorMessage
      : (statusCode < 500 && STATUS_CODES[statusCode]) || 'Internal Server Error',
    timestamp: new Date().toISOString()
  };
  res.status(statusCode).json(errorResponse);
}

