import type { Request, Response, NextFunction } from 'express';
import { mementoConfig } from '@memento/core';
import { readAgentIdHeader } from '../utils/id-header.js';
import { readProjectIdHeader } from '../utils/project-id-header.js';

declare global {
  namespace Express {
    interface Request {
      callerAgentId?: string;
      projectId?: string;
    }
  }
}

export function resolveCallerMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  const headerAgentId = readAgentIdHeader(req, ['x-memento-agent-id']);
  const defaultAgentId = mementoConfig.httpDefaultAgentId?.trim();
  const agentId = req.programmaticAuth?.agentId || headerAgentId || defaultAgentId || undefined;
  const projectId = req.programmaticAuth?.projectId || readProjectIdHeader(req);

  req.callerAgentId = agentId;
  req.projectId = projectId;
  next();
}
