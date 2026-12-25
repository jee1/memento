/**
 * @memento/core - 도구 레지스트리 및 핵심 도구 등록
 * 서버/앱에서 getToolRegistry()로 동일 인스턴스 사용
 */

import { ToolRegistry } from './tool-registry.js';
import type { ToolContext } from './types.js';
import { ToolInputValidationError } from '../shared/errors/tool-input-validation-error.js';
import { JSON_DEPTH_MESSAGE, jsonTextArgsExceedJsonDepth } from '../shared/utils/json-depth.js';
import { RememberTool } from '../domains/memory/remember/remember-tool.js';
import { RecallTool } from '../domains/memory/recall/recall-tool.js';
import { ForgetTool } from '../domains/memory/tools/forget-tool.js';
import { PinTool } from '../domains/memory/tools/pin-tool.js';
import { UnpinTool } from '../domains/memory/tools/unpin-tool.js';
import { MemoryInjectionPrompt } from '../domains/memory/tools/memory-injection-prompt.js';
import { GetMemoryNeighborsTool } from '../domains/memory/tools/get-memory-neighbors-tool.js';
import { SetAnchorTool } from '../domains/anchor/tools/set-anchor-tool.js';
import { GetAnchorTool } from '../domains/anchor/tools/get-anchor-tool.js';
import { SearchLocalTool } from '../domains/anchor/tools/search-local-tool.js';
import { ClearAnchorTool } from '../domains/anchor/tools/clear-anchor-tool.js';
import { ProceduralDiffTool } from '../domains/memory/procedural/procedural-diff-tool.js';
import { ProceduralRollbackTool } from '../domains/memory/procedural/procedural-rollback-tool.js';
import { RememberProcedureTool } from '../domains/memory/procedural/remember-procedure-tool.js';
import { GetIntrospectionSummaryTool } from '../domains/memory/introspection/get-introspection-summary-tool.js';
import { FeedbackTool } from '../domains/memory/tools/feedback-tool.js';
import { GetTelemetrySummaryTool } from '../domains/telemetry/tools/get-telemetry-summary-tool.js';
import { AddRelationTool } from '../domains/relation/tools/add-relation-tool.js';
import { GetRelationsTool } from '../domains/relation/tools/get-relations-tool.js';
import { RemoveRelationTool } from '../domains/relation/tools/remove-relation-tool.js';
import { ExportMemoriesTool } from '../domains/memory/tools/export-memories-tool.js';
import { WipeMemoryTool } from '../domains/memory/tools/wipe-memory-tool.js';
import { LinkMemoryTool } from '../domains/memory/tools/link-memory-tool.js';
import { mementoConfig } from '../shared/config/index.js';
import { flattenNestedToolFilters } from './flatten-tool-params.js';
import { toNfcInput } from '../shared/utils/unicode-nfc.js';
import { callerRecordOwnerId } from './caller-scope.js';


const coreTools = [
  new RememberTool(),
  new RecallTool(),
  new FeedbackTool(),
  new ForgetTool(),
  new PinTool(),
  new UnpinTool(),
  new MemoryInjectionPrompt(),
  new GetMemoryNeighborsTool(),
  new SetAnchorTool(),
  new GetAnchorTool(),
  new SearchLocalTool(),
  new ClearAnchorTool(),
  new ProceduralDiffTool(),
  new ProceduralRollbackTool(),
  new RememberProcedureTool(),
  new GetIntrospectionSummaryTool(),
  new GetTelemetrySummaryTool(),
  new AddRelationTool(),
  new GetRelationsTool(),
  new RemoveRelationTool(),
  new ExportMemoriesTool(),
  new WipeMemoryTool(),
  ...(mementoConfig.memoryLink === 'record' ? [new LinkMemoryTool()] : []),
];

const toolRegistry = new ToolRegistry({
  enableLogging: false,
  enableMetrics: true,
  maxExecutionTime: 30000,
  enableCaching: false,
  cacheSize: 100
});

toolRegistry.registerAll(coreTools.map(tool => tool.getDefinition()));

export function getToolRegistry(): ToolRegistry {
  return toolRegistry;
}

export type ToolsetMode = 'core' | 'full';

/**
 * Tools listed by default. Everything else stays registered and callable — only
 * its definition is withheld from `tools/list`, which is what actually occupies
 * the client's context for the whole session (#769).
 */
export const CORE_TOOLSET = [
  'recall',
  'remember',
  'memory_injection',
  'feedback',
] as const;

const DEFAULT_TOOLSET: ToolsetMode = 'core';

/** `MEMENTO_TOOLSET=full` restores the complete listing; anything else falls back to the default. */
export function resolveToolsetMode(value: string | undefined = process.env.MEMENTO_TOOLSET): ToolsetMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'full' || normalized === 'core') {
    return normalized;
  }
  if (normalized) {
    process.stderr.write(
      `[CONFIG WARN] Unknown MEMENTO_TOOLSET "${value}"; falling back to "${DEFAULT_TOOLSET}"\n`,
    );
  }
  return DEFAULT_TOOLSET;
}

/**
 * The tool definitions a transport should advertise. Both stdio and HTTP read
 * this so the two listings cannot drift apart.
 */
export function getExposedTools(mode: ToolsetMode = resolveToolsetMode()) {
  const all = toolRegistry.getAll();
  if (mode === 'full') {
    return all;
  }
  // 끈 설치에는 link_memory 가 등록되지 않아 목록이 그대로다. 켠 설치에서 빠지면 물음을 받은 모델이 부를 도구가 없다
  const core = new Set<string>([...CORE_TOOLSET, 'link_memory']);
  return all.filter((tool) => core.has(tool.name));
}

export function getAllTools() {
  return toolRegistry.getAll();
}

/** MCP/HTTP 인자에서 중첩 context (예: input.context.owner_id) 추출 */
function telemetryParamsContext(params: unknown): Record<string, unknown> | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const p = params as Record<string, unknown>;
  const input = p.input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const ctx = (input as Record<string, unknown>).context;
    if (ctx && typeof ctx === 'object' && !Array.isArray(ctx)) {
      return ctx as Record<string, unknown>;
    }
  }
  const direct = p.context;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  return null;
}

/** 묶인 호출은 묶인 범위의 owner. 그 밖은 params.owner_id → params.ownerId → input.context?.owner_id → input.context?.agent_id → ToolContext.agentId */
function resolveTelemetryOwnerId(context: ToolContext, params: unknown): string | null {
  return callerRecordOwnerId(context, undefined, requestedTelemetryOwnerId(context, params));
}

function requestedTelemetryOwnerId(context: ToolContext, params: unknown): string | null {
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    const p = params as Record<string, unknown>;
    const top = p.owner_id ?? p.ownerId;
    if (typeof top === 'string' && top.length > 0) {
      return top;
    }
    const nested = telemetryParamsContext(params);
    if (nested) {
      const n = nested.owner_id ?? nested.agent_id;
      if (typeof n === 'string' && n.length > 0) {
        return n;
      }
    }
  }
  if (context.agentId) {
    return context.agentId;
  }
  return null;
}

export async function executeTool(name: string, params: unknown, context: ToolContext) {
  // Client HTTP posts nested `filters`; MCP stdio uses top-level. Flatten once here.
  // MCP stdio, HTTP /mcp, /tools 가 모두 여기를 지나므로 도구 인자의 글을 한 번 NFC 로 맞춘다.
  const flatParams = flattenNestedToolFilters(params);
  // 모든 전송이 여기를 지나므로 JSON 글로 온 인자의 깊이 상한을 여기서 본다
  if (jsonTextArgsExceedJsonDepth(flatParams)) {
    throw new ToolInputValidationError(JSON_DEPTH_MESSAGE);
  }
  const normalizedParams = toNfcInput(flatParams);
  const tel = context.services.telemetryService;
  if (!tel) {
    return await toolRegistry.execute(name, normalizedParams, context);
  }
  const ownerId = resolveTelemetryOwnerId(context, normalizedParams);
  return tel.runWithContext(ownerId, async () => toolRegistry.execute(name, normalizedParams, context));
}
