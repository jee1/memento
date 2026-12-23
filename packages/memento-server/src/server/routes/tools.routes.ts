/**
 * Tools 라우터
 * /tools/* 엔드포인트 처리
 * Phase 1.2: http-server.ts 리팩토링
 */

import { getExposedTools, logger, MEMORY_VERSION_CONFLICT_JSON_RPC_CODE } from '@memento/core';
import type Database from 'better-sqlite3';
import { Router } from 'express';
import type { ServerServices } from '../bootstrap.js';
import { extractToolResultPayload } from '../handlers/tool-result.utils.js';
import { dispatchTool, mapToolDispatchError } from '../audit-tool-dispatch.js';
import { readCallerHeader } from '../utils/caller-header.js';
import { isNotFoundError } from '../utils/mcp-tool-call-error.js';

function httpStatusForToolError(code: number): number {
  if (code === -32602) return 400;
  if (code === -32003) return 403;
  if (code === -32601) return 404;
  if (code === MEMORY_VERSION_CONFLICT_JSON_RPC_CODE) return 409;
  return 500;
}

/**
 * Tools 라우터 생성
 */

export function createToolsRouter(
  db: Database.Database,
  serverServices: ServerServices | null
): Router {
  const router = Router();

  // 도구 목록 조회
  router.get('/', (_req, res) => {
    try {
      const tools = getExposedTools();
      res.json({
        tools,
        count: tools.length,
        server: 'Memento MCP Server'
      });
    } catch (error) {
      logger.error('Tool list retrieval failed', {
        error: error instanceof Error ? error.message : String(error)
      });
      res.status(500).json({
        error: 'Failed to get tools'
      });
    }
  });

  // 도구 실행
  router.post('/:name', async (req, res) => {
    const { name } = req.params;
    const params = req.body;

    try {
      if (!serverServices) {
        return res.status(500).json({
          error: 'Services not initialized',
          message: 'ServerServices가 초기화되지 않았습니다.'
        });
      }

      // 도구 실행
      const toolResult = await dispatchTool(name, params, db, serverServices, {
        transport: 'rest',
        actorId: req.programmaticAuth?.keyId,
        scopes: req.programmaticAuth?.scopes,
        agentId: req.callerAgentId,
        boundAgentId: req.programmaticAuth?.agentId,
        boundProjectId: req.programmaticAuth?.projectId,
        projectId: req.projectId,
        caller: readCallerHeader(req),
      });

      const actualResult = extractToolResultPayload(toolResult);

      // Anchor Map 브로드캐스트는 여기서 도구 이름으로 걸지 않는다.
      // AnchorManager 의 변경 이벤트를 구독해 REST·MCP stdio·/mcp 를 한꺼번에 덮는다
      // (subscribeAnchorMapBroadcast, #866).

      return res.json({
        result: actualResult,
        tool: name,
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      const mapped = mapToolDispatchError(error);
      logger.error('Tool execution failed', {
        tool: name,
        code: mapped.code,
        error: mapped.data,
      });
      return res.status(isNotFoundError(mapped) ? 404 : httpStatusForToolError(mapped.code)).json({
        error: mapped.protocolMessage,
        code: mapped.code,
        tool: name,
        message: typeof mapped.data === 'string' ? mapped.data : mapped.protocolMessage,
      });
    }
  });

  return router;
}
