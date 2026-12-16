import type Database from 'better-sqlite3';
import { ACCESS } from '@memento/core';
import { Router } from 'express';
import { buildRouterCtx } from './agent.routes.context.js';
import {
  handleCaptureSessionEvent,
  handlePostObservationsIngest,
  handlePostSessions,
  handlePostTranscriptsImport,
} from './agent.routes.ingest.js';
import {
  handlePostPersonalPersistApproved,
  handlePostPersonalRun,
} from './agent.routes.personal.js';
import {
  handleApproveCandidate,
  handleGetPromotionCandidates,
  handlePostRetentionEnforce,
  handleRejectCandidate,
} from './agent.routes.promotions.js';
import {
  handleGetProvenance,
  handleGetProvenanceDetail,
  handlePostProvenance,
} from './agent.routes.provenance.js';
import {
  handleDeleteSession,
  handleGetInjectionMetrics,
  handleGetSessionById,
  handleGetSessionExport,
  handleGetSessionInjections,
  handleGetSessionObservations,
  handleGetSessions,
  handleGetSessionsAggregate,
  handlePostInjectionUsage,
} from './agent.routes.sessions.js';
import {
  handleGetCapabilities,
  handleGetOperationsStatus,
} from './agent.routes.status.js';
import {
  createBoundAgentScope,
  nfcAgentProjectIds,
  createBoundSessionCheck,
  operatorOnly,
} from './agent.routes.bound-agent.js';
import type { AgentRouterOptions } from './agent.routes.types.js';
import { requireAccess } from './agent.routes.access.js';

export function createAgentRouter(
  db: Database.Database | null,
  options: AgentRouterOptions = {},
): Router {
  const router = Router();
  const ctx = buildRouterCtx(db, options);
  const { service } = ctx;
  // DB 를 닫은 뒤에는 다음 묶음을 돌지 않는다
  options.registerSessionSweep?.(service ? (shouldStop) => service.sweepExpiredSessions(() => shouldStop() || !ctx.db?.open) : null);
  router.use(nfcAgentProjectIds);
  router.use(createBoundAgentScope(ctx));
  const ownedSession = createBoundSessionCheck(ctx);

  // 라우트마다 접근 선언(requireAccess)이 먼저 온다. 읽기는 tools:read, 쓰기와 지우기는 tools:write 가 필요하다.
  router.get('/capabilities', requireAccess(ACCESS.NONE), (_req, res) => handleGetCapabilities(_req, res, ctx));
  router.get('/sessions', requireAccess(ACCESS.READ), (req, res) => handleGetSessions(req, res, ctx));
  router.get('/sessions/aggregate', requireAccess(ACCESS.READ), operatorOnly, (_req, res) => handleGetSessionsAggregate(_req, res, ctx));
  router.get('/operations/status', requireAccess(ACCESS.READ), operatorOnly, (req, res) => handleGetOperationsStatus(req, res, ctx));
  router.post('/personal\\:run', requireAccess(ACCESS.READ), (req, res) => handlePostPersonalRun(req, res, ctx));
  router.post('/personal\\:persist-approved', requireAccess(ACCESS.WRITE), (req, res) => handlePostPersonalPersistApproved(req, res, ctx));
  router.post('/sessions', requireAccess(ACCESS.WRITE), (req, res) => handlePostSessions(req, res, ctx));
  router.post('/observations:ingest', requireAccess(ACCESS.WRITE), (req, res) => handlePostObservationsIngest(req, res, ctx));
  router.post('/transcripts/import', requireAccess(ACCESS.WRITE), operatorOnly, (req, res) => handlePostTranscriptsImport(req, res, ctx));
  router.post('/sessions/:id\\:pre-compact', requireAccess(ACCESS.WRITE), ownedSession, (req, res) => handleCaptureSessionEvent(req, res, ctx, 'PRE_COMPACT'));
  router.post('/sessions/:id\\:stop', requireAccess(ACCESS.WRITE), ownedSession, (req, res) => handleCaptureSessionEvent(req, res, ctx, 'STOP'));
  router.post('/sessions/:id/injections/:injectionId/usage', requireAccess(ACCESS.WRITE), ownedSession, (req, res) => handlePostInjectionUsage(req, res, ctx));
  router.get('/injections/metrics', requireAccess(ACCESS.READ), operatorOnly, (_req, res) => handleGetInjectionMetrics(_req, res, ctx));
  router.get('/sessions/:id/injections', requireAccess(ACCESS.READ), ownedSession, (req, res) => handleGetSessionInjections(req, res, ctx));
  router.get('/sessions/:id', requireAccess(ACCESS.READ), ownedSession, (req, res) => handleGetSessionById(req, res, ctx));
  router.get('/sessions/:id/observations', requireAccess(ACCESS.READ), ownedSession, (req, res) => handleGetSessionObservations(req, res, ctx));
  router.post('/provenance', requireAccess(ACCESS.WRITE), operatorOnly, (req, res) => handlePostProvenance(req, res, ctx));
  router.get('/provenance', requireAccess(ACCESS.READ), operatorOnly, (req, res) => handleGetProvenance(req, res, ctx));
  router.get('/provenance/detail', requireAccess(ACCESS.READ), operatorOnly, (req, res) => handleGetProvenanceDetail(req, res, ctx));
  router.get('/memory/promotion-candidates', requireAccess(ACCESS.READ), operatorOnly, (req, res) => handleGetPromotionCandidates(req, res, ctx));
  router.post('/memory/promotion-candidates/:candidateId\\:approve', requireAccess(ACCESS.READ_WRITE), operatorOnly, (req, res) => handleApproveCandidate(req, res, ctx));
  router.post('/memory/promotion-candidates/:candidateId\\:reject', requireAccess(ACCESS.READ_WRITE), operatorOnly, (req, res) => handleRejectCandidate(req, res, ctx));
  router.post('/retention:enforce', requireAccess(ACCESS.DELETE), operatorOnly, (_req, res) => handlePostRetentionEnforce(_req, res, ctx));
  router.get('/sessions/:id/export', requireAccess(ACCESS.READ), ownedSession, (req, res) => handleGetSessionExport(req, res, ctx));
  router.delete('/sessions/:id', requireAccess(ACCESS.DELETE), ownedSession, (req, res) => handleDeleteSession(req, res, ctx));

  return router;
}
