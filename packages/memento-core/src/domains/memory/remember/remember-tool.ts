/**
 * Remember Tool - 기억 저장 도구
 *
 * 즉시 저장 (Issue #89): 메모리 항목은 DB에 append-only로 저장된 직후 응답을 반환한다.
 * consolidation 등 augmentation은 BatchScheduler 워커에서 비동기 수행되며,
 * 호출자는 augmentation 완료를 기다리지 않는다.
 *
 * 분해 (#582): 각 메모리 타입 로직은 remember-tool-*.ts 모듈로 분리됨.
 */

import { randomUUID } from 'node:crypto';
import { mementoConfig } from '../../../shared/config/index.js';
import { ToolInputValidationError } from '../../../shared/errors/tool-input-validation-error.js';
import { ToolScopeForbiddenError } from '../../../shared/errors/tool-scope-forbidden-error.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { validateSource } from '../../../shared/validation/source-uri.js';
import { anyAttachmentMemory, memoryCarriesAttachmentText } from '../../../shared/utils/attachment-egress.js';
import { typeParamRequiredFields, validateProceduralMemoryFields, validateTypeParam } from '../../../shared/utils/type-param-validator.js';
import { BaseTool } from '../../../tools/base-tool.js';
import type { ToolContext, ToolDefinition, ToolResult } from '../../../tools/types.js';
import { ATTACHMENT_CALL_DEADLINE_MS } from '../../../shared/config/attachment-config.js';
import { callerHasAgentSlots, callerRecordOwnerId } from '../../../tools/caller-scope.js';
import { RememberSchema } from './remember-tool-schema.js';
import type { RememberParams } from './remember-tool-schema.js';
import type { RememberToolHost } from './remember-tool-host.js';
import { handleCoreMemory } from './remember-tool-core.js';
import { handleVaultMemory } from './remember-tool-vault.js';
import { handleMemoryItem, type MemoryItemContext } from './remember-tool-memory-item.js';
import { validateReflectionNotesJson } from './remember-tool-reflection.js';
import type { MemoryTypeRequest } from '../../../shared/types/memory.types.js';
import { AttachmentError, toAttachmentFailureCode, type AttachmentFailureKind } from '../attachment/attachment-errors.js';
import type { IngestedAttachments } from './remember-tool-attachments.js';
import { descriptionLease } from '../attachment/attachment-description-job.js';
import { readJob } from '../attachment/attachment-transcription-job.js';
import { sameAudioPayload } from './remember-tool-audio.js';
import { commitFailureKind, jobPlansOf, withJobCommitLock } from './remember-tool-job-commit.js';

export type { RememberParams } from './remember-tool-schema.js';

/**
 * 켠 설치에만 광고하는 attachments 와, 그 자리를 만들려고 줄인 type, update_mode 설명 (spec 4.1).
 * 꺼진 설치의 remember 정의는 이것을 쓰지 않아 지금과 글자 그대로 같다. core 정의 합계 7,500자 안이어야 한다(toolset.spec.ts).
 */
const ENABLED_SCHEMA_PATCH = {
  type: '기억 타입. core, vault 는 key-value. 보존 기간은 문서',
  update_mode: '갱신 방식(replace, incremental, versioned). content 는 합치지 않는다',
  attachments: {
    type: 'array',
    description: '첨부 받는 폴더 안 파일(그림, PDF)의 상대 경로. 서버가 글자를 읽어 넣는다. 그림을 볼 수 있으면 description 에 보이는 것, 도표의 값과 축, 화면 상태를 적어라. 얼굴로 사람을 특정해 적지 말라. 원본은 보관하지 않아 기억을 지워도 파일은 남고, 옮기거나 지우면 기억의 경로가 깨진다. 본문은 설정된 LLM 제공자로 가기도 한다',
    maxItems: 5,
    items: {
      type: 'object',
      properties: { path: { type: 'string' }, description: { type: 'string', maxLength: 2000 } },
      required: ['path'],
    },
  },
} as const;

/**
 * 받아쓰기 명령을 정한 설치의 attachments 설명(spec 19.3)과, 그 자리를 만들려고 줄인 update_mode 설명.
 * update_mode 의 괄호 목록은 같은 칸의 enum 과 겹쳐 뺀다. 단계 2 의 뜻(지워도 파일은 남음, 도표의 값과 축, 설정된 LLM 제공자 고지)은 그대로 둔다
 */
const STT_SCHEMA_PATCH = {
  update_mode: '갱신 방식. content 는 합치지 않는다',
  attachments:
    '받는 폴더 안 그림, PDF, 소리의 상대 경로. 서버가 글을 읽어 넣고, 소리는 기억을 먼저 만든 뒤 받아쓴 글을 몇 분 뒤 넣는다(상태는 recall attachments). 그림이 보이면 보이는 것, 도표의 값과 축, 화면을 description 에. 얼굴로 사람을 특정하지 말라. 원본은 보관하지 않아 기억을 지워도 파일은 남고 옮기거나 지우면 경로가 깨진다. 본문은 설정된 LLM 제공자로 가기도 한다',
} as const;

/**
 * PDF 쪽 글자 읽기를 켠 설치(spec 20.6)는 오래 걸린다는 말을 두 설명의 「읽어 넣…」 뒤에 끼운다.
 * 그 자리는 type 설명의 문서 안내와, 칸 이름과 같은 말뿐인 tags 설명을 빼서 만든다
 */
const PAGE_OCR_SCHEMA_PATCH = {
  type: '기억 타입. core, vault 는 key-value',
  addNote: (description: string) => description.replace(/서버가 (?:글자를 읽어 넣는다|글을 읽어 넣고)/, '$&(글 층 없는 PDF 는 쪽마다 몇 초)'),
} as const;

/**
 * 그림 설명 명령을 정한 설치(spec 21.1)는 설명을 적지 않아도 된다는 말을 그림 설명 안내 뒤에 끼운다.
 * 그 자리는 칸 이름과 같은 말뿐인 tags, source 설명을 빼서 만든다
 */
const DESCRIBE_SCHEMA_PATCH = {
  addNote: (description: string) => description.replace(' 얼굴로 사람을', ' 적지 않으면 서버가 나중에 채운다. 얼굴로 사람을'),
} as const;

/**
 * 복사본을 보관하는 설치(spec 10.7)는 원본을 보관하지 않는다는 문장을 복사본이 사라지는 때로 바꾼다.
 * 그 자리는 칸 이름과 같은 말뿐인 tags, source 설명을 빼서 만든다
 */
const STORE_SCHEMA_PATCH = {
  addNote: (description: string) =>
    description.replace(/원본은 보관하지 않아 [^.]*깨진다\./, '복사본을 두고 기억이 지워지면(자동 정리도) 함께 지운다. 오래 둘 파일은 받는 폴더에 두라.'),
} as const;

/**
 * 실패 로그와 Reflexion 에 경로와 설명이 남지 않게 attachments 칸 전체를 가린다. 모양이 깨져 있어도 가린다 (spec 4.4).
 * task_goal 은 Reflexion 이 새 기억의 본문으로 쓴다. 첨부 글이 옮겨 적혔어도 그 기억에는 첨부 표시가 없어 함께 뺀다 (#1937).
 * 첨부 기억을 고치는 호출에는 attachments 칸이 없어 고치려던 기억을 본다
 */
function redactAttachments<T>(params: T, db: ToolContext['db']): T {
  if (!params || typeof params !== 'object') return params;
  if ('attachments' in params) return { ...params, attachments: '[redacted]', task_goal: undefined };
  return mayRewriteAttachmentMemory(params, db) ? { ...params, task_goal: undefined } : params;
}

/** 절차는 이름으로도 고칠 대상을 찾는다. 그때는 어느 기억인지 모르므로 첨부 기억이 있는 설치면 그렇다고 본다. DB 를 읽지 못해도 그렇다 */
function mayRewriteAttachmentMemory(params: object, db: ToolContext['db']): boolean {
  try {
    if ('memory_id' in params && typeof params.memory_id === 'string') return memoryCarriesAttachmentText(db, params.memory_id);
    return 'update_mode' in params && 'workflow_name' in params && anyAttachmentMemory(db);
  } catch {
    return true;
  }
}

/** 같은 소리 응답의 unsaved: 호출자가 보낸 인자 이름(type 밖). 스키마 기본값이 붙기 전의 값으로 센다 */
function sentArgNames(params: unknown): string[] {
  return params && typeof params === 'object' ? Object.keys(params).filter((name) => name !== 'type') : [];
}

function clampToNow(iso: string | undefined): string | undefined {
  return iso !== undefined && new Date(iso).getTime() > Date.now() ? new Date().toISOString() : iso;
}

/** 작업 행이 커밋되지 않았으면(같은 소리, 같은 요청, 오류, 대기열 참) 사본을 지운다. 커밋됐으면 일꾼 몫이다. 보관할 복사본은 저마다 행을 보고 거둔다 */
async function discardUncommittedCopies(context: ToolContext, { audio, descriptions, copies }: IngestedAttachments): Promise<void> {
  const { db } = context;
  await copies?.undo((run) => withJobCommitLock(db, () => DatabaseUtils.runTransaction(db, run))).catch(() => undefined);
  if (!audio && descriptions.length === 0) return;
  try {
    const { discardDescribeCopy, discardSpooledAudio } = await import('./remember-tool-attachments.js');
    if (audio && !readJob(context.db, audio.spooled.jobId)) discardSpooledAudio(audio.spooled);
    for (const copy of descriptions) {
      if (!descriptionLease.read(context.db, copy.jobId)) discardDescribeCopy(copy);
    }
  } catch {
    // 정리 실패가 원래 결과를 덮지 않게 한다. 행 없는 사본은 다음 기동 정리가 지운다
  }
}

export class RememberTool extends BaseTool {
  constructor() {
    super(
      'remember',
      'Save a memory for later sessions.',
      {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: '저장할 내용. episodic 에서 record 를 주면 생략'
          },
          record: {
            type: 'object',
            description: 'episodic 작업 기록',
            properties: {
              decision: { type: 'string', description: '결정' },
              rationale: { type: 'string', description: '근거' },
              rejected: { type: 'string', description: '버린 대안' },
              failed: { type: 'string', description: '안 통한 것. 빈 문자열 허용' },
              next_blocker: { type: 'string', description: '다음 걸림돌' },
            },
            required: ['decision', 'rationale', 'rejected', 'failed', 'next_blocker'],
          },
          type: {
            type: 'string',
            enum: ['working', 'episodic', 'semantic', 'procedural', 'core', 'vault'],
            description: `기억 타입
- working: 지금 처리 중인 정보 (48시간 뒤 삭제)
- episodic: 사건, 작업 완료 기록 (30일 미사용 시 망각)
- semantic: 지식, 사실 (180일)
- procedural: 방법, 절차 (90일)
- core: 에이전트 정체성, 규칙 (key-value, 무기한, always_load 옵션)
- vault: 불변 사실 (key-value, 무기한, immutable 옵션)`
          },
          key: {
            type: 'string',
            description: 'core/vault 키 (필수)'
          },
          value: {
            type: 'string',
            description: 'core/vault 값 (필수)'
          },
          always_load: {
            type: 'boolean',
            default: false
          },
          immutable: {
            type: 'boolean',
            default: true
          },
          task_goal: {
            type: 'string',
            description: 'procedural 작업 목표'
          },
          steps: {
            type: 'string',
            description: 'procedural 단계 (JSON 배열 문자열)'
          },
          reflection_notes: {
            type: 'string',
            description: 'procedural Reflexion 기록 (JSON 객체 문자열)'
          },
          workflow_name: {
            type: 'string',
            description: '프로세스 이름'
          },
          skill_name: {
            type: 'string',
            description: '기술 이름'
          },
          trigger_conditions: {
            type: 'string',
            description: '트리거 조건 (JSON 객체 문자열)'
          },
          memory_id: {
            type: 'string',
            description: '갱신 대상 id. procedural 은 workflow_name+skill_name 도 된다. update_mode 와 함께. 없으면 새 기억(incremental 은 비슷한 기억을 덮기도 함). versioned 는 새 id 반환'
          },
          update_mode: {
            type: 'string',
            enum: ['replace', 'incremental', 'versioned'],
            description: `갱신 방식. content 는 합치지 않고 바꾼다. 안 보낸 칸은 비거나 기본값
- replace: 덮어쓰기
- incremental: steps 이어붙이기. procedural 외에는 tags 합집합, importance 큰 값
- versioned: 새 행, 옛 행 유지(VERSION_OF)`
          },
          expected_version: {
            type: 'integer',
            minimum: 1,
            description: '갱신 시 현재 버전. 불일치면 409 memory_version_conflict'
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '태그'
          },
          importance: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            default: 0.5
          },
          source: { type: 'string', description: '출처' },
          privacy_scope: {
            type: 'string',
            enum: ['private', 'team', 'public'],
            default: 'private'
          },
        },
        // 런타임(validateTypeParam)이 강제하는 것과 동일한 제약을 광고한다 (#853).
        required: typeParamRequiredFields(),
        additionalProperties: false,
      }
    );
    if (mementoConfig.attachmentsEnabled) {
      const properties = (this.inputSchema as { properties: Record<string, { description?: string; maxItems?: number }> }).properties;
      properties.type!.description = ENABLED_SCHEMA_PATCH.type;
      properties.update_mode!.description = mementoConfig.sttCommand ? STT_SCHEMA_PATCH.update_mode : ENABLED_SCHEMA_PATCH.update_mode;
      properties.attachments = {
        ...ENABLED_SCHEMA_PATCH.attachments,
        ...(mementoConfig.sttCommand ? { description: STT_SCHEMA_PATCH.attachments } : {}),
        maxItems: mementoConfig.attachmentMaxPerCall,
      };
      if (mementoConfig.imageDescribeCommand) {
        properties.attachments.description = DESCRIBE_SCHEMA_PATCH.addNote(properties.attachments.description!);
        delete properties.tags!.description;
        delete properties.source!.description;
      }
      if (mementoConfig.attachmentStoreMaxBytes > 0) {
        properties.attachments.description = STORE_SCHEMA_PATCH.addNote(properties.attachments.description!);
        delete properties.tags!.description;
        delete properties.source!.description;
      }
      if (mementoConfig.attachmentPdfOcrMaxPages > 0) {
        properties.type!.description = PAGE_OCR_SCHEMA_PATCH.type;
        properties.update_mode!.description = STT_SCHEMA_PATCH.update_mode;
        properties.attachments.description = PAGE_OCR_SCHEMA_PATCH.addNote(properties.attachments.description!);
        delete properties.tags!.description;
      }
    }
  }

  /** 첨부 변환은 자체 상한(300초)이 먼저 끊고 그 오류를 돌려준다. 더한 30초는 글을 얻은 뒤 저장에 쓰는 몫이다 */
  override getDefinition(): ToolDefinition {
    return {
      ...super.getDefinition(),
      executionLimitMs: (params) => {
        const attachments = (params as { attachments?: unknown } | null | undefined)?.attachments;
        return Array.isArray(attachments) && attachments.length > 0 ? ATTACHMENT_CALL_DEADLINE_MS + 30_000 : undefined;
      },
    };
  }

  // protected 메서드를 RememberToolHost 인터페이스로 노출하는 위임 객체
  private readonly host: RememberToolHost = {
    logInfo: (msg, data) => this.logInfo(msg, data),
    logWarning: (msg, data) => this.logWarning(msg, data),
    logError: (err, ctx, data) => this.logError(err, ctx, data),
    createSuccessResult: (data) => this.createSuccessResult(data),
    createErrorResult: (error, message, data) => {
      const payload = {
        success: false,
        error: { code: error, message: message ?? error },
        ...(data ? { data } : {}),
      };
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(payload, null, 2),
          },
        ],
        error,
        ...(message ? { message } : {}),
      };
    },
  };

  /** type·source·procedural 필드를 검증하고 저장할 type 을 정한다. 유효한 source 는 정규화해 params 에 되쓴다 */
  private validateInput(parsedParams: RememberParams): MemoryTypeRequest {
    const { type: rawType, source: source_param, reflection_notes, workflow_name, skill_name, trigger_conditions } = parsedParams;

    const typeValidation = validateTypeParam(rawType, 'remember');
    if (!typeValidation.isValid) {
      throw new ToolInputValidationError(typeValidation.message || 'type 파라미터는 필수입니다.');
    }

    const sourceValidation = validateSource(source_param);
    if (!sourceValidation.isValid) {
      const msg = sourceValidation.message ?? 'source URI 형식이 유효하지 않습니다';
      if (mementoConfig.sourceStrict) {
        throw new ToolInputValidationError(`❌ remember: ${msg}`);
      }
      this.logWarning(`⚠️  remember: ${msg} (source='${source_param}')`);
    } else if (sourceValidation.normalizedSource) {
      parsedParams.source = sourceValidation.normalizedSource;
    }

    const type = (rawType || typeValidation.defaultType || 'episodic') as MemoryTypeRequest;

    if (type === 'procedural') {
      if (reflection_notes != null) {
        validateReflectionNotesJson(reflection_notes);
      }
      try {
        validateProceduralMemoryFields({ workflow_name, skill_name, trigger_conditions });
      } catch (error) {
        throw new ToolInputValidationError(`Procedural Memory 필드 검증 실패: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (parsedParams.memory_id && (type === 'core' || type === 'vault')) {
      throw new ToolInputValidationError(
        'memory_id는 core/vault 타입에 사용할 수 없습니다. core/vault는 key로 대상을 지정합니다',
      );
    }
    return type;
  }

  /** memory_item 쓰기 맥락: 호출자(owner·process·session)와 저장 메타데이터 */
  private buildMemoryItemContext(
    parsedParams: RememberParams,
    context: ToolContext,
    type: MemoryTypeRequest,
    ownerId: string | null,
    origin_source: string,
    startTime: number,
    importanceGiven: boolean,
  ): MemoryItemContext {
    const sessionId = parsedParams.session_id ?? context.sessionId ?? null;
    const isImplicitTarget = !parsedParams.memory_id;
    return {
      type,
      ownerId,
      processId: parsedParams.process_id ?? context.processId ?? null,
      sessionId,
      numTimes: parsedParams.num_times ?? 1,
      sourceSessionId: parsedParams.source_session_id ?? sessionId,
      confidenceVal: parsedParams.confidence ?? null,
      origin_source,
      startTime,
      importanceGiven,
      project_id_param: parsedParams.project_id ?? (isImplicitTarget ? context.projectId : undefined),
      // 미래 시각은 지금으로 자른다. 망각이 last_mentioned_at 을 마지막 사용으로 세므로 미리 걸어 두는 연장을 막는다 (#1938)
      last_mentioned_at_param: clampToNow(parsedParams.last_mentioned_at) ?? null,
    };
  }

  /** 실패 코드와 종류만 남긴다(#2110). owner 와 요청 id 를 비워 내용 해시가 든 행과 잇지 않는다 */
  private recordAttachmentFailure(context: ToolContext, code: string, kind: AttachmentFailureKind): void {
    context.services.telemetryService?.record({
      eventType: 'memory.attachment.failed',
      outcome: 'failure',
      errorCode: toAttachmentFailureCode(code),
      extraData: { kind },
      ownerId: null,
      requestId: randomUUID(),
    });
  }

  private attachmentErrorResult(error: AttachmentError, context: ToolContext, kind = error.kind ?? 'unknown'): ToolResult {
    this.recordAttachmentFailure(context, error.code, kind);
    this.logWarning('remember 첨부 실패', { code: error.code, attachment_index: error.attachmentIndex ?? null });
    return this.host.createErrorResult(error.code, error.message, {
      ...(error.attachmentIndex !== undefined ? { attachment_index: error.attachmentIndex } : {}),
      ...(error.limit ? { limit: error.limit } : {}),
    });
  }

  async handle(params: RememberParams, context: ToolContext): Promise<ToolResult> {
    const startTime = Date.now();
    try {
      // 꺼진 설치에 억지로 넣은 attachments 는 모양 검증보다 먼저 attachments_disabled 로 답한다 (spec 16)
      if (!mementoConfig.attachmentsEnabled && (params as { attachments?: unknown }).attachments !== undefined) {
        this.recordAttachmentFailure(context, 'attachments_disabled', 'unknown');
        return this.host.createErrorResult('attachments_disabled', new AttachmentError('attachments_disabled').message);
      }
      const parsedParams = RememberSchema.parse(params);
      const ownerId = callerRecordOwnerId(context, parsedParams.owner_id, context.agentId);
      const type = this.validateInput(parsedParams);
      this.validateDatabase(context);

      const { key, value, always_load, immutable } = parsedParams;
      let attachments: IngestedAttachments | null = null;
      // 첨부는 새 기억에만 붙어(스키마) 저장할 범위가 곧 같은 소리 찾기의 범위다
      const scope = { ownerId, projectId: parsedParams.project_id ?? context.projectId ?? null };
      if (parsedParams.attachments) {
        try {
          // 변환 모듈(자식 프로세스, 모듈 찾기)은 첨부가 든 호출에서만 불러온다. 꺼진 설치는 불러오지 않는다
          const { ingestAttachments } = await import('./remember-tool-attachments.js');
          const ingested = await ingestAttachments(parsedParams.attachments, context, scope);
          if (ingested.kind === 'same_audio') return this.host.createSuccessResult(sameAudioPayload(ingested.hit, sentArgNames(params), ingested.stored));
          attachments = ingested;
        } catch (error) {
          if (!(error instanceof AttachmentError)) throw error;
          return this.attachmentErrorResult(error, context);
        }
      }
      const origin_source = JSON.stringify({
        tool: 'remember',
        caller: 'user',
        timestamp: new Date().toISOString(),
        context: {
          type,
          has_content: !!parsedParams.content,
          has_key: !!key,
          has_value: !!value
        },
        ...(attachments ? { attachments: attachments.origin } : {}),
      });

      if (type === 'core' || type === 'vault') {
        if (!key || !value) throw new ToolInputValidationError(`type='${type}'일 때는 key와 value가 필수입니다`);
        if (!callerHasAgentSlots(context)) throw new ToolScopeForbiddenError(`이 토큰으로는 type='${type}' 기억을 저장하지 않습니다`);
        return type === 'core'
          ? await handleCoreMemory({ key, value, always_load, origin_source, ownerId, startTime }, context, this.host)
          : await handleVaultMemory({ key, value, immutable, origin_source, ownerId, startTime }, context, this.host);
      }

      try {
        return await handleMemoryItem(
          parsedParams,
          context,
          {
            ...this.buildMemoryItemContext(parsedParams, context, type, ownerId, origin_source, startTime, params.importance != null),
            ...(attachments ? { attachmentBody: attachments.body, attachmentSummaries: attachments.summaries } : {}),
            ...(attachments ? jobPlansOf(attachments, scope, sentArgNames(params)) : {}),
          },
          this.host
        );
      } catch (error) {
        // 넣는 트랜잭션 안에서 다시 본 대기열 상한(attachment_busy)이나 복사본 놓기의 실패
        if (!(error instanceof AttachmentError)) throw error;
        return this.attachmentErrorResult(error, context, error.kind ?? commitFailureKind(attachments));
      } finally {
        if (attachments) await discardUncommittedCopies(context, attachments);
      }
    } catch (error) {
      const executionTime = Date.now() - startTime;
      await this.handleFailure(
        error instanceof Error ? error : new Error(String(error)),
        redactAttachments(params, context.db),
        context,
        executionTime
      );
      throw error;
    }
  }
}
