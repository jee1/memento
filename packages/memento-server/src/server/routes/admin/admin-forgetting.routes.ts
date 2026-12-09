/**
 * Admin: forgetting event audit log, 소프트 삭제 목록과 되살리기 (#2004)
 */

import type { Router } from 'express';
import type Database from 'better-sqlite3';
import {
  listForgettingEvents,
  listSoftDeletedMemories,
  logger,
  mementoConfig,
  parseAdminMemoryItemIdParam,
  undeleteMemory,
  WipeMemoryTool,
  type ForgettingEventAction,
} from '@memento/core';
import type { ServerServices } from '../../bootstrap.js';
import { dashboardSessionIdentity } from '../../middleware/session-auth.middleware.js';

const FORGETTING_ACTIONS: ForgettingEventAction[] = ['soft', 'hard', 'review', 'wipe', 'undelete'];
const SOFT_DELETED_MAX_LIMIT = 200;
const UNDELETE_REJECTION_STATUS = { not_deleted: 409, purged: 410, not_found: 404 } as const;

function parsePageNumber(raw: unknown, fallback: number, min: number, max: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

export function registerAdminForgettingRoutes(
  router: Router,
  db: Database.Database | null,
  serverServices: ServerServices | null,
): void {
  router.get('/forgetting/soft-deleted', (req, res) => {
    if (!db) {
      return res.status(503).json({ error: 'DB unavailable' });
    }
    const limit = parsePageNumber(req.query.limit, 50, 1, SOFT_DELETED_MAX_LIMIT);
    const offset = parsePageNumber(req.query.offset, 0, 0, 999_999);
    if (limit === null || offset === null) {
      return res.status(400).json({ error: `limit must be 1-${SOFT_DELETED_MAX_LIMIT}, offset 0-999999` });
    }
    try {
      return res.json({ limit, offset, ...listSoftDeletedMemories(db, { limit, offset }) });
    } catch (error) {
      logger.error('soft-deleted memory list failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json({ error: 'Internal error' });
    }
  });

  router.post('/forgetting/soft-deleted/:memory_id/undelete', async (req, res) => {
    if (!db) {
      return res.status(503).json({ error: 'DB unavailable' });
    }
    const parsedId = parseAdminMemoryItemIdParam(req.params.memory_id ?? '');
    if ('error' in parsedId) {
      return res.status(parsedId.status).json({ error: parsedId.error });
    }
    try {
      const actor = dashboardSessionIdentity(res);
      const result = await undeleteMemory(db, parsedId.memoryId, { embeddingService: serverServices?.embeddingService, actor });
      if (result.kind === 'rejected') {
        return res
          .status(UNDELETE_REJECTION_STATUS[result.reason])
          .json({ error: 'Undelete rejected', code: result.reason });
      }
      logger.info('soft-deleted memory undeleted', {
        memory_id: result.memory_id,
        actor,
        reindex: result.reindex,
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      logger.error('memory undelete failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json({ error: 'Internal error' });
    }
  });

  router.post('/forgetting/wipe', async (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: 'DB unavailable' });
      }

      if (!mementoConfig.wipeMemoryEnabled) {
        return res.status(403).json({ error: 'Forbidden', message: 'Wipe memory is disabled by configuration' });
      }

      const wipeTool = new WipeMemoryTool();
      const result = await wipeTool.handle(req.body, {
        db,
        services: {} as any,
        agentId: req.callerAgentId,
      });

      return res.json(result);
    } catch (error) {
      logger.error('forgetting wipe failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json({
        error: 'Wipe failed',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  router.get('/forgetting/events', (req, res) => {
    try {
      if (!db) {
        return res.status(503).json({ error: 'DB unavailable' });
      }

      const table = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memory_forgetting_event'`)
        .get();
      if (!table) {
        return res.status(503).json({ error: 'memory_forgetting_event table not found; run db:migrate' });
      }

      const memoryId = typeof req.query.memory_id === 'string' ? req.query.memory_id : undefined;
      const actionRaw = typeof req.query.action === 'string' ? req.query.action : undefined;
      if (actionRaw && !FORGETTING_ACTIONS.includes(actionRaw as ForgettingEventAction)) {
        return res.status(400).json({ error: 'Invalid action', allowed: FORGETTING_ACTIONS });
      }

      const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 50;
      const offsetRaw = typeof req.query.offset === 'string' ? Number.parseInt(req.query.offset, 10) : 0;
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
      const offset = Number.isFinite(offsetRaw) ? offsetRaw : 0;

      const events = listForgettingEvents(db, {
        memory_id: memoryId,
        action: actionRaw as ForgettingEventAction | undefined,
        limit,
        offset,
      });

      return res.json({
        count: events.length,
        limit,
        offset,
        events,
      });
    } catch (error) {
      logger.error('forgetting events query failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(500).json({
        error: 'Internal error',
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });
}
