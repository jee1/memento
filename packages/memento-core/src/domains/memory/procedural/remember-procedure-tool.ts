/**
 * Remember Procedure Tool - 절차 기억 전용 저장 엔드포인트 (Issue #57 Phase 2)
 *
 * 전용 엔드포인트·검증·로깅 분리. 저장 로직은 RememberTool의 procedural 경로를 재사용합니다.
 */

import { clientSafeReason } from '../../../shared/errors/caller-error.js';
import { z } from 'zod';
import { formatValidationErrors,validateReflectionNotes } from '../../../shared/utils/reflection-notes-schema.js';
import { validateProceduralMemoryFields } from '../../../shared/utils/type-param-validator.js';
import { BaseTool } from '../../../tools/base-tool.js';
import type { ToolContext,ToolResult } from '../../../tools/types.js';
import { callerRecordOwnerId } from '../../../tools/caller-scope.js';
import { RememberTool } from '../remember/remember-tool.js';

export class RememberProcedureTool extends BaseTool {
  private readonly rememberTool: RememberTool;

  constructor() {
    super(
      'remember_procedure',
      'Procedural Memory만 저장하는 전용 엔드포인트입니다. workflow_name, skill_name, steps 등 절차 필드를 검증한 뒤 저장합니다.',
      {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: '저장할 절차 설명 (필수)',
          },
          task_goal: { type: 'string', description: '작업 목표 (Procedural Memory용)' },
          steps: { type: 'string', description: '단계별 절차 (JSON 배열 문자열)' },
          reflection_notes: { type: 'string', description: 'Reflexion 기록 (JSON 객체 문자열)' },
          workflow_name: { type: 'string', description: '프로세스 이름 (예: 데이터 마이그레이션, API 배포)' },
          skill_name: { type: 'string', description: '기술/능력 이름 (예: 스키마 백업, 데이터 검증)' },
          trigger_conditions: { type: 'string', description: '트리거 조건 (JSON 객체 문자열)' },
          update_mode: {
            type: 'string',
            enum: ['replace', 'incremental', 'versioned'],
            description: '업데이트 모드: replace(교체), incremental(steps 이어붙이기, content 는 교체), versioned(버전 관리)',
          },
          tags: { type: 'array', items: { type: 'string' }, description: '태그 목록' },
          importance: { type: 'number', minimum: 0, maximum: 1, description: '중요도 (0-1)', default: 0.5 },
          source: { type: 'string', description: '출처' },
          privacy_scope: {
            type: 'string',
            enum: ['private', 'team', 'public'],
            description: '프라이버시 범위',
            default: 'private',
          },
          owner_id: {
            type: 'string',
            description: '다중 에이전트 시 소유자 식별자 (미설정 시 context.agentId 사용)',
          },
          process_id: {
            type: 'string',
            description: 'Memori Attribution: 프로세스(에이전트/프로그램) 식별자 (Issue #87, 미설정 시 context.processId 사용)',
          },
          session_id: {
            type: 'string',
            description: 'Memori Attribution: 세션(작업 흐름) 식별자 (Issue #87, 미설정 시 context.sessionId 사용)',
          },
        },
        required: ['content'],
      }
    );
    this.rememberTool = new RememberTool();
  }

  /**
   * Given: 유효한 procedural 파라미터와 context.
   * When: handle 호출.
   * Then: remember(type=procedural) 위임 후 memory_id·type 반환.
   *
   * Given: content 누락 또는 검증 실패.
   * When: handle 호출.
   * Then: invalid_params 또는 validation_failed 에러.
   */
  async handle(params: unknown, context: ToolContext): Promise<ToolResult> {
    const raw = params as Record<string, unknown>;
    const invalid = this.validateProcedureInput(raw);
    if (invalid) return invalid;

    if (!context.db) {
      return this.createErrorResult('database_unavailable', '데이터베이스를 사용할 수 없습니다.');
    }

    this.logInfo('remember_procedure 호출', {
      workflow_name: raw.workflow_name ?? null,
      skill_name: raw.skill_name ?? null,
    });

    // callerRecordOwnerId 의 owner 불일치 throw 는 save_failed 로 바꾸지 않는다 (#1285).
    const rememberParams = buildRememberParams(raw, context);

    try {
      return await this.rememberTool.handle(rememberParams, context);
    } catch (err) {
      const message = errorMessage(err);
      this.logError(err instanceof Error ? err : new Error(message), 'remember_procedure 위임 실패', {
        workflow_name: raw.workflow_name,
        skill_name: raw.skill_name,
      });
      // 위임한 remember 의 입력 검증 사유는 호출자가 고칠 내용이라 그대로 싣는다.
      const reason = err instanceof z.ZodError ? message : clientSafeReason(err, 'remember_procedure 저장 실패');
      return this.createErrorResult('save_failed', reason);
    }
  }

  /** params 객체 → content → procedural 필드 → reflection_notes 순서로 검증한다. */
  private validateProcedureInput(raw: Record<string, unknown>): ToolResult | null {
    if (!raw || typeof raw !== 'object') {
      return this.createErrorResult('invalid_params', 'params는 객체여야 합니다.');
    }

    const content = raw.content;
    if (content === undefined || content === null || (typeof content === 'string' && content.trim() === '')) {
      return this.createErrorResult('invalid_params', 'content는 필수이며 비어 있을 수 없습니다.');
    }

    try {
      validateProceduralMemoryFields({
        workflow_name: raw.workflow_name as string | null | undefined,
        skill_name: raw.skill_name as string | null | undefined,
        trigger_conditions: raw.trigger_conditions as string | null | undefined,
      });
    } catch (err) {
      const message = errorMessage(err);
      this.logWarning('Procedural 필드 검증 실패', { message });
      return this.createErrorResult('validation_failed', `Procedural Memory 필드 검증 실패: ${message}`);
    }

    const reflectionNotes = raw.reflection_notes;
    if (reflectionNotes === undefined || reflectionNotes === null || reflectionNotes === '') return null;
    const result = validateReflectionNotes(String(reflectionNotes));
    if (result.isValid) return null;
    const message = formatValidationErrors(result);
    this.logWarning('reflection_notes 검증 실패', { message });
    return this.createErrorResult('validation_failed', `reflection_notes 스키마 검증 실패:\n${message}`);
  }
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** 비어 있지 않은 문자열이면 trim 값, 아니면 fallback. */
function trimmedOr(value: unknown, fallback: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function buildRememberParams(raw: Record<string, unknown>, context: ToolContext) {
  const importance =
    typeof raw.importance === 'number' && raw.importance >= 0 && raw.importance <= 1 ? raw.importance : 0.5;
  const privacy_scope: 'private' | 'team' | 'public' =
    raw.privacy_scope === 'team' || raw.privacy_scope === 'public' ? raw.privacy_scope : 'private';
  return {
    ...raw,
    type: 'procedural' as const,
    content: String(raw.content),
    importance,
    privacy_scope,
    owner_id: callerRecordOwnerId(context, trimmedOr(raw.owner_id, undefined), context.agentId) ?? undefined,
    process_id: trimmedOr(raw.process_id, context.processId ?? undefined),
    session_id: trimmedOr(raw.session_id, context.sessionId ?? undefined),
  };
}
