/**
 * 서버 컨텍스트 모듈
 * @memento/core: createToolContext 등 export
 */

import type Database from 'better-sqlite3';
import type { ServerServices } from './bootstrap.js';
import type { SearchCaller } from './shared/types/search.types.js';
import type { ToolContext } from './tools/types.js';

export interface ServerContext {
  db: Database.Database;
  services: ServerServices;
  /** HTTP/MCP 요청별 에이전트 식별자 (미설정 시 ToolContext.agentId 생략) */
  agentId?: string;
  /** API 토큰에 묶인 agent — 헤더로 자기신고한 agentId 와 달리 신뢰할 수 있다 (caller-scope 의 기준) */
  boundAgentId?: string;
  /** HTTP/MCP 요청별 프로젝트 식별자 (미설정 시 ToolContext.projectId 생략) */
  projectId?: string;
  /** API 토큰에 묶인 project — 헤더로 자기신고한 projectId 와 달리 신뢰할 수 있다 (#1094) */
  boundProjectId?: string;
  /** 검색 호출 주체 표시 (#1910) */
  caller?: SearchCaller;
  /** 호출자 스코프가 기억 본문을 읽어도 되는가 (#1920). ToolContext.canReadMemories 로 그대로 간다 */
  canReadMemories?: boolean;
  /** 호출자가 이 기계의 파일을 여는가 (#1937). ToolContext.localFiles 로 그대로 간다 */
  localFiles?: boolean;
}

export function createServerContext(
  db: Database.Database,
  services: ServerServices
): ServerContext {
  return { db, services };
}

export function createToolContext(serverContext: ServerContext): ToolContext;
export function createToolContext(db: Database.Database, services: ServerServices): ToolContext;
export function createToolContext(
  serverContextOrDb: ServerContext | Database.Database,
  services?: ServerServices
): ToolContext {
  if (services !== undefined) {
    const db = serverContextOrDb as Database.Database;
    const serverContext = createServerContext(db, services);
    return createToolContextFromServerContext(serverContext);
  }
  const serverContext = serverContextOrDb as ServerContext;
  return createToolContextFromServerContext(serverContext);
}

function createToolContextFromServerContext(serverContext: ServerContext): ToolContext {
  return {
    db: serverContext.db,
    ...(serverContext.agentId ? { agentId: serverContext.agentId } : {}),
    ...(serverContext.boundAgentId ? { boundAgentId: serverContext.boundAgentId } : {}),
    ...(serverContext.projectId ? { projectId: serverContext.projectId } : {}),
    ...(serverContext.boundProjectId ? { boundProjectId: serverContext.boundProjectId } : {}),
    ...(serverContext.caller ? { caller: serverContext.caller } : {}),
    ...(serverContext.canReadMemories !== undefined ? { canReadMemories: serverContext.canReadMemories } : {}),
    ...(serverContext.localFiles ? { localFiles: true } : {}),
    services: {
      searchEngine: serverContext.services.searchEngine,
      hybridSearchEngine: serverContext.services.hybridSearchEngine,
      vectorSearchEngine: serverContext.services.vectorSearchEngine,
      embeddingService: serverContext.services.embeddingService,
      forgettingPolicyService: serverContext.services.forgettingPolicyService,
      performanceMonitor: serverContext.services.performanceMonitor,
      databaseOptimizer: serverContext.services.databaseOptimizer,
      errorLoggingService: serverContext.services.errorLoggingService,
      anchorManager: serverContext.services.anchorManager,
      relationGraph: serverContext.services.relationGraph,
      repositories: serverContext.services.repositories,
      failureDetector: serverContext.services.failureDetector,
      reflexionWorker: serverContext.services.reflexionWorker,
      metaMemoryService: serverContext.services.metaMemoryService,
      batchScheduler: serverContext.services.batchScheduler,
      introspectionScanCache: serverContext.services.introspectionScanCache,
      telemetryService: serverContext.services.telemetryService,
      attachmentTranscription: serverContext.services.attachmentTranscription,
      attachmentDescription: serverContext.services.attachmentDescription
    }
  };
}
