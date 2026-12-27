/**
 * Memory Injection 프롬프트 도구
 * MCP 프롬프트 인터페이스를 통한 관련 기억 주입
 */

import { z } from 'zod';
import { mementoConfig } from '../../../shared/config/index.js';
import { logger } from '../../../shared/utils/logger.js';
import { PIIMasker } from '../../../shared/utils/pii-masker.js';
import { fenceServerNotes, fenceStoredMaterial } from '../../../shared/utils/stored-material-fence.js';
import { BaseTool } from '../../../tools/base-tool.js';
import { callerMemoryScope, callerRecordOwnerId, resolveCallerAgentId } from '../../../tools/caller-scope.js';
import { CommonSchemas, type ToolContext, type ToolResult } from '../../../tools/types.js';
import {
  buildKnowledgeContextBundle,
  sectionTokens,
  type ItemFilterMeta,
  type KnowledgeContextBundle,
} from '../services/knowledge-context-bundle-builder.js';
import { normalizeMemoryTypesForHybridItemSearch } from '../utils/normalize-memory-types-for-item-search.js';
import {
  buildResponseRelatedMemories,
  fitRelatedToBudget,
  formatRelatedMemoriesSection,
  type RelatedMemories,
} from '../related/related-memories.js';
import { memoryDateLabels } from '../repositories/memory-item-repository.js';
import { hideAttachmentText } from '../attachment/attachment-auto-text.js';
import { addRelatedLocations, briefLocationLines, createServerNotesLoader } from './memory-injection-server-notes.js';
import { handleAutoSetAnchor } from '../recall/recall-tool-anchor-rotation.js';
import { createPartialNotesProvider, partialSupersedeLines } from '../supersede/supersede-partial-notes.js';
import type { RecallToolHost } from '../recall/recall-tool-host.js';
import { DatabaseUtils } from '../../../shared/utils/database.js';
import { supersedeByActiveTargetSql } from '../../../shared/utils/memory-filter-sql.js';
import { rejectionGateTelemetryExtra, searchCallerExtra } from '../../telemetry/index.js';
import type Database from 'better-sqlite3';

/** 프로젝트 인계 브리프 태그 (#1271) */
const PROJECT_BRIEF_TAG = 'project-brief';

/** 임시 조치, 한 자리. 주입 경로만 수면 통합 요약을 후보에서 뺀다. */
const EXCLUDE_SUMMARIES = { excludeConsolidationSummaries: true } as const;

function resolveItemFilter(bundle: KnowledgeContextBundle): ItemFilterMeta {
  return bundle.itemFilter ?? {
    applied: false,
    threshold: mementoConfig.memoryInjectionItemScoreMin,
    scored: 0,
    kept: bundle.itemCount,
    dropped: 0,
  };
}

function recordItemFilteredTelemetry(input: {
  telemetryService: ToolContext['services']['telemetryService'];
  caller: ToolContext['caller'];
  bundle: KnowledgeContextBundle;
  itemFilter: ItemFilterMeta;
  scope: Pick<ToolContext, 'boundAgentId' | 'boundProjectId'>;
  ownerId: string | string[] | undefined;
  startedAt: number;
}): void {
  const gate = input.bundle.rejectionGate;
  const owner = input.ownerId;
  input.telemetryService?.record({
    eventType: 'memory.injection.item_filtered',
    outcome: input.bundle.itemCount === 0 ? 'empty' : 'success',
    latencyMs: Date.now() - input.startedAt,
    ownerId: callerRecordOwnerId(input.scope, undefined, Array.isArray(owner) ? owner[0] : owner),
    extraData: {
      ...rejectionGateTelemetryExtra(gate),
      ...searchCallerExtra('memory_injection', input.caller),
      item_filter_threshold: input.itemFilter.threshold,
      item_filter_kept: input.itemFilter.kept,
      item_filter_dropped: input.itemFilter.dropped,
      item_filter_empty: input.itemFilter.kept === 0 && input.itemFilter.scored > 0,
    },
  });
}

// core 목록 페이로드 상한(toolset.spec.ts) 때문에 짧게 둔다
const INCLUDE_PROJECT_BRIEF_DESCRIPTION =
  'true at session start: prepend project brief';

interface ProjectBriefRow {
  id: string;
  content: string;
  version: number | null;
}

/**
 * 프로젝트의 최신 브리프 1건. versioned 갱신은 새 행을 만들므로 created_at 최신이 현재 판이다.
 * semantic 만 본다 — 작업 기록(episodic)에 태그가 붙어도 브리프로 잡히지 않게.
 */
function findProjectBrief(
  db: Database.Database,
  projectId: string,
  ownerId: string | string[] | undefined,
): ProjectBriefRow | undefined {
  const owners = ownerId === undefined ? [] : Array.isArray(ownerId) ? ownerId : [ownerId];
  const ownerSql = owners.length > 0 ? `AND owner_id IN (${owners.map(() => '?').join(',')})` : '';
  const row = DatabaseUtils.get(db, `
    SELECT id, content, version FROM memory_item mi
    WHERE project_id = ?
      AND type = 'semantic'
      AND COALESCE(is_deleted, 0) = 0
      AND NOT ${supersedeByActiveTargetSql('mi')}
      AND EXISTS (SELECT 1 FROM json_each(COALESCE(tags, '[]')) WHERE value = ?)
      ${ownerSql}
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `, [projectId, PROJECT_BRIEF_TAG, ...owners]) as ProjectBriefRow | undefined;
  return row && hideAttachmentText(db, [row])[0];
}

/** 싣는 호출이면 저장 자료 경계 안에 넣을 본문, 아니면 있다고 알리는 한 줄 */
function projectBriefText(
  db: Database.Database,
  brief: ProjectBriefRow,
  projectId: string | undefined,
  include: boolean,
): { body?: string; hint?: string } {
  const date = memoryDateLabels(db, [brief.id]).get(brief.id);
  const label = `project-brief v${brief.version ?? 1} (${projectId}, memory_id ${brief.id}${date ? `, ${date}` : ''})`;
  return include
    ? { body: `# 프로젝트 브리프 — ${label}\n\n${brief.content}` }
    : { hint: `> ${label} 있음 — 필요 시 memory_injection(include_project_brief: true) 또는 recall` };
}

function relatedDateLabels(db: Database.Database, related: RelatedMemories | undefined): ReadonlyMap<string, string> {
  return memoryDateLabels(db, related?.items.map((item) => item.memory_id) ?? []);
}

/**
 * 연관 기억과 그 첨부 위치 줄은 본문이 쓰고 남은 예산만 쓴다. 시각(#2159)은 연관 기억 건수와 위치 줄 수가
 * 시각이 없을 때보다 줄지 않아야 붙인다. 줄면 연관 절의 시각부터 빼고, 그래도 줄면 본문 요약을 더 줄인 것(tight)을 쓰고,
 * 그래도 줄면 시각을 모두 뺀다. tight 에서는 연관 절의 시각을 다시 붙여 먼저 시도한다.
 */
function fitBodyAndRelated(
  bundle: KnowledgeContextBundle,
  candidates: RelatedMemories | undefined,
  tokenBudget: number,
  dates: ReadonlyMap<string, string>,
) {
  const fit = (body: NonNullable<KnowledgeContextBundle['undated']>, relatedDates?: ReadonlyMap<string, string>) => {
    // 앞 절과 잇는 빈 줄 몫(2글자)을 한 토큰으로 뺀다.
    const left = tokenBudget - body.tokenEstimate - sectionTokens(fenceServerNotes(body.serverNoteLines)) - 1;
    const related = fitRelatedToBudget(candidates, left, relatedDates);
    const section = related ? formatRelatedMemoriesSection(related, relatedDates) : '';
    const notes = addRelatedLocations(body.serverNoteLines, related, tokenBudget - body.tokenEstimate - sectionTokens(section));
    return { body, related, section, notes, locations: notes.lines.length - body.serverNoteLines.length };
  };
  // bundle.undated 가 있으면 본문에 시각이 실렸다
  if (!bundle.undated) return fit(bundle);
  const plain = fit(bundle.undated);
  const keeps = (tried: typeof plain) =>
    (tried.related?.items.length ?? 0) >= (plain.related?.items.length ?? 0) && tried.locations >= plain.locations;
  const tries = [fit(bundle, dates), fit(bundle)];
  if (bundle.tight) tries.push(fit(bundle.tight, dates), fit(bundle.tight));
  return tries.find(keeps) ?? plain;
}

const MemoryInjectionSchema = z.object({
  query: z.string().describe('검색할 내용의 핵심 낱말을 넣으세요. 이슈 번호, 기능 이름, 파일을 앞에 두고 조사와 어미는 빼도 됩니다. 발화에 주제가 없으면 앞 대화의 주제를 넣으세요. 예: \'#1729 한국어 임베딩 모델 교체 설계\''),
  token_budget: z.number().optional().describe('토큰 예산 (기본값: 1000)'),
  max_memories: z.number().optional().describe('최대 기억 개수 (기본값: 5)'),
  memory_types: z.array(CommonSchemas.MemoryType).optional().describe('포함할 기억 타입들'),
  importance_threshold: z.number().optional().describe('중요도 임계값 (기본값: 0.5)'),
  // Project-scoped memory (Issue #81)
  project_id: z.string().max(200).optional()
    .describe('지정 시 해당 프로젝트 기억만 주입. 미지정 시 전체 기억에서 검색'),
  owner_id: z.union([z.string(), z.array(z.string())]).optional()
    .describe('소유자(owner) 범위로 결과를 제한합니다. 미지정 시 owner 필터를 적용하지 않습니다.'),
  include_project_brief: z.boolean().optional().describe(INCLUDE_PROJECT_BRIEF_DESCRIPTION)
});

export class MemoryInjectionPrompt extends BaseTool {
  constructor() {
    super(
      'memory_injection',
      'Load a short digest of related memories. Call it first when a session or a new task starts.',
      {
        type: 'object',
        properties: {
          query: { 
            type: 'string', 
            description: '검색할 내용의 핵심 낱말을 넣으세요. 이슈 번호, 기능 이름, 파일을 앞에 두고 조사와 어미는 빼도 됩니다. 발화에 주제가 없으면 앞 대화의 주제를 넣으세요. 예: \'#1729 한국어 임베딩 모델 교체 설계\'' 
          },
          token_budget: { 
            type: 'number', 
            description: '토큰 예산 (기본값: 1000)',
            default: 1000
          },
          max_memories: { 
            type: 'number', 
            description: '최대 기억 개수 (기본값: 5)',
            default: 5
          },
          memory_types: { 
            type: 'array',
            items: {
              type: 'string',
              enum: ['working', 'episodic', 'semantic', 'procedural', 'core', 'vault']
            },
            description: '포함할 기억 타입들',
            default: ['working', 'episodic', 'semantic', 'procedural']
          },
          importance_threshold: {
            type: 'number',
            description: '중요도 임계값 (기본값: 0.5)',
            default: 0.5
          },
          project_id: {
            type: 'string',
            description: '지정 시 해당 프로젝트 기억만 주입. 미지정 시 전체 기억에서 검색',
            maxLength: 200
          },
          owner_id: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ],
            description: '소유자 범위로 결과를 제한'
          },
          include_project_brief: {
            type: 'boolean',
            description: INCLUDE_PROJECT_BRIEF_DESCRIPTION
          }
        },
        required: ['query']
      }
    );
  }

  async handle(params: unknown, context: ToolContext): Promise<ToolResult> {
    const {
      query,
      token_budget = 1000,
      max_memories = 5,
      memory_types = ['working', 'episodic', 'semantic', 'procedural'],
      importance_threshold: _importance_threshold = 0.5,
      project_id,
      owner_id,
      include_project_brief = false
    } = MemoryInjectionSchema.parse(params);
    const injectionStartedAt = Date.now();

    try {
      logger.info('Memory Injection 시작', {
        query,
        token_budget
      });

      if (!context.db) {
        throw new Error('데이터베이스가 연결되지 않았습니다');
      }

      if (!context.services.hybridSearchEngine) {
        throw new Error('하이브리드 검색 엔진이 사용할 수 없습니다');
      }

      const invalidTypes = memory_types.filter((t) => t === 'core' || t === 'vault');
      if (invalidTypes.length > 0) {
        this.logWarning(
          'memory_types 배열에서 core/vault는 memory_item 검색에 사용할 수 없습니다. 자동으로 제거합니다.',
          {
            invalid_types: invalidTypes,
            original_memory_types: memory_types,
            suggestion: 'Core/Vault 조회는 recall Tool의 type 파라미터를 사용하세요.',
          },
        );
      }

      const memoryTypesForBundle = normalizeMemoryTypesForHybridItemSearch(memory_types);

      // #1943: 부분 대체 표시는 주입된 옛 값이 그대로 쓰이는 것을 막는다. #1937: 첨부 위치 줄은 원본을 여는 길을 알린다.
      // 두 줄 모두 저장 자료 경계 밖 서버 표시 경계에 두고, 그 경계까지 token_budget 안에 넣도록 번들이 맞춘다.
      // 부분 대체 조회는 기억 id 별로 한 번씩만 한다.
      const partialNotes = createPartialNotesProvider(context.db, (error) =>
        this.logWarning('memory_injection_partial_supersede_failed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      const bundle = await buildKnowledgeContextBundle(
        {
          db: context.db,
          hybridSearchEngine: context.services.hybridSearchEngine,
          metaMemoryService: context.services.metaMemoryService,
        },
        {
          query,
          tokenBudget: token_budget,
          maxMemories: max_memories,
          memoryTypes: memoryTypesForBundle,
          projectId: project_id,
          ownerId: owner_id,
          itemScoreMin: mementoConfig.memoryInjectionItemScoreMin,
          loadServerNotes: createServerNotesLoader(context, partialNotes),
          showDates: true,
          sentenceQuery: mementoConfig.memoryInjectionQuerySentences ? query : undefined,
          ...EXCLUDE_SUMMARIES,
        },
      );

      logger.info('Memory Injection 완료', {
        memoryCount: bundle.itemCount,
        tokenCount: bundle.tokenEstimate,
      });

      const itemFilter = resolveItemFilter(bundle);

      if (
        mementoConfig.autoSetAnchorDefault
        && bundle.topMemoryId
        && context.services.anchorManager
      ) {
        const anchorHost: RecallToolHost = {
          logInfo: (message, additionalData) => this.logInfo(message, additionalData),
          logWarning: (message, additionalData) => this.logWarning(message, additionalData),
          logError: (error, contextLabel, additionalData) =>
            this.logError(error, contextLabel, additionalData),
          validateService: <T>(service: T | undefined, serviceName: string): asserts service is T => {
            this.validateService(service, serviceName);
          },
          createSuccessResult: (data) => this.createSuccessResult(data),
        };
        await handleAutoSetAnchor(
          anchorHost,
          [{
            id: bundle.topMemoryId,
            memory_id: bundle.topMemoryId,
            content: '',
            type: 'episodic',
            importance: 0,
            created_at: new Date().toISOString(),
          }],
          resolveCallerAgentId(context, 'default'),
          context
        );
      }

      // 검색 지연 telemetry 에 연관 기억 조회 시간이 섞이지 않게 먼저 남긴다.
      // 부분 대체 조회(한 번)는 예산 맞추기에 필요해 번들 안에서 돌아 이 시간에 들어간다.
      recordItemFilteredTelemetry({
        telemetryService: context.services.telemetryService,
        caller: context.caller,
        bundle,
        itemFilter,
        scope: context,
        ownerId: owner_id,
        startedAt: injectionStartedAt,
      });
      // 번들이 서버 표시 경계까지 합쳐 예산을 맞췄다. 연관 기억은 그 나머지만 쓴다.
      const partialCount = partialSupersedeLines(bundle.memoryIds, partialNotes(bundle.memoryIds)).length;
      const candidates = await buildResponseRelatedMemories(context, {
        resultIds: bundle.memoryIds,
        callerScope: callerMemoryScope(context),
        ownerId: owner_id,
        projectId: project_id,
        ...EXCLUDE_SUMMARIES,
      });
      const { body, related, section: relatedSection, notes } = fitBodyAndRelated(
        bundle,
        candidates,
        token_budget,
        relatedDateLabels(context.db, candidates),
      );
      const { lines: noteLines, tokens: noteTokens } = notes;

      // 브리프 프로젝트는 인자 → X-Memento-Project-Id 순. 검색 필터에는 쓰지 않는다 (기존 결과 불변).
      const briefProjectId = project_id || context.projectId;
      const brief = briefProjectId ? findProjectBrief(context.db, briefProjectId, owner_id) : undefined;
      const briefText = brief && projectBriefText(context.db, brief, briefProjectId, include_project_brief);
      const briefLocations = include_project_brief ? await briefLocationLines(context, brief?.id) : [];
      const material = [
        briefText?.body,
        bundle.itemCount > 0 ? [body.promptText, relatedSection].filter(Boolean).join('\n\n') : '',
      ].filter(Boolean);
      const message = [
        material.length > 0 ? fenceStoredMaterial(material.join('\n\n---\n\n')) : '',
        // 저장 자료 경계 밖. 본문은 이 경계의 표시 값을 맞출 수 없어 흉내 낼 수 없다
        fenceServerNotes([...briefLocations, ...noteLines]),
        bundle.itemCount === 0 ? bundle.promptText : '',
        briefText?.hint,
      ].filter(Boolean).join('\n\n');

      return this.createSuccessResult({
        message,
        memories_used: bundle.itemCount,
        // 번들과 같은 셈(4글자 1토큰)으로 서버 표시 경계와 연관 기억 절까지 센다
        token_estimate: body.tokenEstimate + noteTokens + sectionTokens(relatedSection),
        query: bundle.query,
        item_filter: itemFilter,
        ...(related ? { related_count: related.items.length } : {}),
        ...(partialCount > 0 ? { partially_superseded_count: partialCount } : {}),
        ...(brief ? {
          project_brief: {
            memory_id: brief.id,
            project_id: briefProjectId,
            version: brief.version ?? 1,
            included: include_project_brief,
          },
        } : {}),
      });

    } catch (error) {
      const maskedError = error instanceof Error ? PIIMasker.maskError(error) : { message: String(error), name: 'Error' };
      logger.error('Memory Injection 실패', {
        error: maskedError.message
      });
      throw error;
    }
  }
}
