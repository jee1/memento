import {
  AgentIntegrationError,
  AgentLifecycleService,
  callerMemoryScope,
  SqliteAgentIntegrationRepository,
  exceedsJsonDepth,
  JSON_DEPTH_MESSAGE,
  logger,
} from '@memento/core';
import type { AgentContextInjectionBundle, CallerMemoryScope } from '@memento/core';
import type { Request, Response } from 'express';
import { BATCH_EVENTS, BATCH_PAYLOAD_BYTES } from './agent.routes.constants.js';
import { injectionDto, observationDto } from './agent.routes.dto.js';
import { prepareEvent } from './agent.routes.events.js';
import { recordOwnerOf, toolBindingOf } from './agent.routes.bound-agent.js';
import { callerCanReadMemories, injectionWithheld, sessionForCaller } from './agent.routes.access.js';
import { initialInjectionQuery, injectionScope } from './agent.routes.injection.js';
import type { AgentRouterCtx } from './agent.routes.types.js';
import { parsePayload, writeError } from './agent.routes.utils.js';

export async function handlePostSessions(
  req: Request,
  res: Response,
  ctx: AgentRouterCtx,
): Promise<Response> {
  try {
    const { service, db, injectionService, buildInjection, recordInjection, initialInjectionTokenBudget } = ctx;
    if (!service || !db) throw new AgentIntegrationError('Database unavailable', 'SCHEMA_NOT_READY', 503, true);
    const prepared = prepareEvent(req.body, (owner) => recordOwnerOf(req, owner));
    if (prepared.eventType !== 'SESSION_START') {
      throw new AgentIntegrationError('SESSION_START is required', 'INTERNAL_ERROR', 400);
    }
    const result = service.capture(prepared);
    // 주입 묶음은 기억 본문이다. 읽기 스코프가 없는 토큰에는 만들지도 돌려주지도 않는다(기록은 그대로 받는다).
    const injection = injectionService && callerCanReadMemories(req)
      ? await buildInjection({
          trigger: 'session_start',
          query: initialInjectionQuery(prepared),
          scope: injectionScope(prepared),
          tokenBudget: initialInjectionTokenBudget,
          callerScope: callerMemoryScope(toolBindingOf(req)),
        })
      : null;
    if (injection) {
      recordInjection(injection, prepared.scope.ownerId ?? null, prepared.sessionId);
    }
    return res.status(201).json({
      session: sessionForCaller(req, service.getSession(prepared.sessionId)!),
      observation: observationDto(
        new SqliteAgentIntegrationRepository(db).getObservation(result.observationId)!,
      ),
      result: {
        event_id: result.eventId,
        status: result.status,
        reason_code: result.reasonCode,
        observation_id: result.observationId,
        late_arrival: result.lateArrival,
      },
      initial_injection: injection ? injectionDto(injection) : null,
      ...injectionWithheld(req),
    });
  } catch (error) {
    return writeError(res, error);
  }
}

interface BatchPrepResult {
  prepared?: ReturnType<typeof prepareEvent>;
  tooDeep?: boolean;
  errorResult?: { event_id: string; status: string; reason_code: string; late_arrival: boolean };
}

function prepareBatchEvent(item: unknown, recordOwner: (owner: string | undefined) => string | undefined): BatchPrepResult {
  try {
    // 묶음은 건별로 답한다. 깊이 상한도 이벤트마다 보고 넘는 이벤트만 실패로 둔다(본문 검사는 봉투만 본다)
    if (exceedsJsonDepth(item)) {
      const failed = prepareBatchError(item, new AgentIntegrationError(JSON_DEPTH_MESSAGE, 'INVALID_PAYLOAD', 400, false));
      return { ...failed, tooDeep: true };
    }
    return { prepared: prepareEvent(item, recordOwner) };
  } catch (error) {
    return prepareBatchError(item, error);
  }
}

function prepareBatchError(item: unknown, error: unknown): BatchPrepResult {
  const eventId =
    item && typeof item === 'object' && 'event_id' in item
    && typeof (item as { event_id?: unknown }).event_id === 'string'
      ? (item as { event_id: string }).event_id
      : '';
  if (error instanceof AgentIntegrationError) {
    return { errorResult: { event_id: eventId, status: 'INVALID', reason_code: error.reasonCode, late_arrival: false } };
  }
  return { errorResult: { event_id: eventId, status: 'DEGRADED', reason_code: 'INTERNAL_ERROR', late_arrival: false } };
}

function captureOneBatchEvent(
  service: InstanceType<typeof AgentLifecycleService>,
  prepared: ReturnType<typeof prepareEvent>,
): object {
  try {
    const result = service.capture(prepared);
    return {
      event_id: result.eventId,
      status: result.status,
      reason_code: result.reasonCode,
      observation_id: result.observationId,
      late_arrival: result.lateArrival,
    };
  } catch (error) {
    if (error instanceof AgentIntegrationError && error.reasonCode === 'IDEMPOTENCY_CONFLICT') {
      throw error;
    }
    if (error instanceof AgentIntegrationError) {
      return { event_id: prepared.eventId, status: 'INVALID', reason_code: error.reasonCode, late_arrival: false };
    }
    return { event_id: prepared.eventId, status: 'DEGRADED', reason_code: 'INTERNAL_ERROR', late_arrival: false };
  }
}

async function maybePreCompactInjection(
  ctx: AgentRouterCtx,
  prepared: ReturnType<typeof prepareEvent>,
  payload: Record<string, unknown>,
  tokenBudget: number,
  callerScope: CallerMemoryScope,
): Promise<AgentContextInjectionBundle | null> {
  if (!ctx.injectionService) return null;
  return ctx.buildInjection({
    trigger: 'pre_compact',
    query: typeof payload.context_summary === 'string' ? payload.context_summary : '',
    scope: injectionScope(prepared),
    tokenBudget,
    callerScope,
  });
}

export function handlePostObservationsIngest(req: Request, res: Response, ctx: AgentRouterCtx): Response {
  try {
    const { service } = ctx;
    if (!service) throw new AgentIntegrationError('Database unavailable', 'SCHEMA_NOT_READY', 503, true);
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    if (events.length > BATCH_EVENTS) {
      throw new AgentIntegrationError('Agent event batch exceeds configured limits', 'BATCH_TOO_LARGE', 413);
    }
    const preparedEvents: BatchPrepResult[] = events.map((item: unknown) => prepareBatchEvent(item, (owner) => recordOwnerOf(req, owner)));
    const tooDeep = preparedEvents.filter((item) => item.tooDeep).length;
    if (tooDeep > 0) logger.warn('Agent events refused for JSON nesting depth', { path: req.path, refused: tooDeep, batch: events.length });
    const safeBatchBytes = Buffer.byteLength(
      JSON.stringify(preparedEvents.flatMap(item => item.prepared ? [item.prepared] : [])),
      'utf8',
    );
    if (safeBatchBytes > BATCH_PAYLOAD_BYTES) {
      throw new AgentIntegrationError('Agent event batch exceeds configured limits', 'BATCH_TOO_LARGE', 413);
    }
    const results = preparedEvents.map((item) => {
      if (!item.prepared) return item.errorResult;
      return captureOneBatchEvent(service, item.prepared);
    });
    return res.json({ results });
  } catch (error) {
    return writeError(res, error);
  }
}

export function handlePostTranscriptsImport(req: Request, res: Response, ctx: AgentRouterCtx): Response {
  try {
    const { transcriptImporter } = ctx;
    if (!transcriptImporter) {
      throw new AgentIntegrationError('Database unavailable', 'SCHEMA_NOT_READY', 503, true);
    }
    const result = transcriptImporter.import({
      transcript: req.body?.jsonl,
      dryRun: req.body?.dry_run,
    });
    return res.status(result.dryRun ? 200 : 201).json({
      dry_run: result.dryRun,
      valid: true,
      session_id: result.sessionId,
      line_count: result.total,
      accepted_count: result.accepted,
      duplicate_count: result.duplicates,
      redacted_count: result.redacted,
      dropped_count: result.dropped,
      lines: result.lines.map(line => ({
        line: line.line,
        event_id: line.eventId,
        status: line.status,
        reason_code: line.reasonCode,
        observation_id: line.observationId,
        late_arrival: line.lateArrival,
      })),
    });
  } catch (error) {
    return writeError(res, error);
  }
}

export async function handleCaptureSessionEvent(
  req: Request,
  res: Response,
  ctx: AgentRouterCtx,
  expectedType: 'PRE_COMPACT' | 'STOP',
): Promise<Response> {
  try {
    const { service, recordInjection, initialInjectionTokenBudget } = ctx;
    if (!service) throw new AgentIntegrationError('Database unavailable', 'SCHEMA_NOT_READY', 503, true);
    const prepared = prepareEvent({ ...req.body, session_id: req.params.id }, (owner) => recordOwnerOf(req, owner));
    if (prepared.eventType !== expectedType) {
      throw new AgentIntegrationError(`${expectedType} is required`, 'INTERNAL_ERROR', 400);
    }
    const result = service.capture(prepared);
    const session = service.getSession(prepared.sessionId)!;
    const payload = parsePayload(prepared);
    const tokenBudget = typeof payload.token_budget === 'number'
      ? payload.token_budget
      : initialInjectionTokenBudget;
    const injection = expectedType === 'PRE_COMPACT' && callerCanReadMemories(req)
      ? await maybePreCompactInjection(ctx, prepared, payload, tokenBudget, callerMemoryScope(toolBindingOf(req)))
      : null;
    if (injection) {
      recordInjection(injection, session.ownerId, session.id);
    }
    return res.json({
      session: sessionForCaller(req, session),
      result: {
        event_id: result.eventId,
        status: result.status,
        reason_code: result.reasonCode,
        observation_id: result.observationId,
        late_arrival: result.lateArrival,
      },
      ...(expectedType === 'PRE_COMPACT'
        ? { injection: injection ? injectionDto(injection) : null, ...injectionWithheld(req) }
        : { summary_job_id: session.summaryMemoryId }),
    });
  } catch (error) {
    return writeError(res, error);
  }
}
