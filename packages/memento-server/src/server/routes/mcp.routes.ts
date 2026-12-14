import { Router } from 'express';
import type Database from 'better-sqlite3';
import type { ServerServices } from '../bootstrap.js';
import {
  handleMcpModernMethodNotAllowed,
  handleMcpSseConnection,
  handleSseMessagePost,
  handleStreamableMcpPost,
  sendMcpCorsPreflight
} from './mcp/handlers.js';
import type { SSETransport } from './mcp/types.js';
import { settleDetached } from '../utils/settle-detached.js';

export type { SSETransport } from './mcp/types.js';

/**
 * MCP 라우터 생성
 */
export function createMcpRouter(
  db: Database.Database | null,
  serverServices: ServerServices | null,
  transports: Record<string, SSETransport>
): Router {
  const router = Router();

  router.options('/mcp', sendMcpCorsPreflight);
  router.options('/messages', sendMcpCorsPreflight);
  router.get('/mcp', (req, res) => settleDetached(() => handleMcpSseConnection(req, res, transports), 'MCP SSE connection failed', res));
  router.delete('/mcp', (req, res) => settleDetached(() => handleMcpModernMethodNotAllowed(req, res), 'MCP DELETE failed', res));
  router.post('/mcp', (req, res) => settleDetached(() => handleStreamableMcpPost(req, res, db, serverServices), 'MCP request failed', res));
  router.post('/messages', (req, res) =>
    settleDetached(() => handleSseMessagePost(req, res, db, serverServices, transports), 'MCP message failed', res)
  );

  return router;
}
