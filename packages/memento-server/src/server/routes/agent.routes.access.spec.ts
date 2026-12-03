import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { createAgentRouter } from './agent.routes.js';
import { isAccessDeclaration } from './agent.routes.access.js';

type RouteLayer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } };

const routes = () => (createAgentRouter(null).stack as RouteLayer[]).flatMap((layer) => (layer.route ? [layer.route] : []));

function runDeclaration(handle: unknown, scopes: string[]): { status?: number; passed: boolean } {
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  const next = vi.fn();
  (handle as (req: Request, res: Response, next: () => void) => void)(
    { programmaticAuth: { scopes } } as unknown as Request,
    res as unknown as Response,
    next,
  );
  return { status: res.status.mock.calls[0]?.[0] as number | undefined, passed: next.mock.calls.length === 1 };
}

describe('/api/v1/agent route access declarations', () => {
  it('declares access as the first handler of every route', () => {
    const undeclared = routes()
      .filter((route) => !isAccessDeclaration(route.stack[0]?.handle))
      .map((route) => `${Object.keys(route.methods).join(',')} ${route.path}`);
    expect(undeclared).toEqual([]);
  });

  it('lets tools:invoke and both tool scopes through every route', () => {
    for (const route of routes()) {
      for (const scopes of [['tools:invoke'], ['tools:read', 'tools:write']]) {
        expect(runDeclaration(route.stack[0]?.handle, scopes).passed, `${route.path} ${scopes.join(',')}`).toBe(true);
      }
    }
  });

  it('needs tools:read for reads and tools:write for writes', () => {
    const outcome = (method: string, path: string, scopes: string[]) => {
      const route = routes().find((candidate) => candidate.path === path && candidate.methods[method]);
      expect(route, `${method} ${path}`).toBeDefined();
      return runDeclaration(route!.stack[0]?.handle, scopes);
    };
    expect(outcome('get', '/sessions/:id/export', ['tools:write'])).toMatchObject({ passed: false, status: 403 });
    expect(outcome('get', '/sessions/:id/export', ['tools:read'])).toMatchObject({ passed: true });
    expect(outcome('post', '/personal\\:run', ['tools:write'])).toMatchObject({ passed: false, status: 403 });
    expect(outcome('post', '/observations:ingest', ['tools:write'])).toMatchObject({ passed: true });
    expect(outcome('post', '/observations:ingest', ['tools:read'])).toMatchObject({ passed: false, status: 403 });
    expect(outcome('post', '/sessions', ['tools:write'])).toMatchObject({ passed: true });
    expect(outcome('delete', '/sessions/:id', ['tools:read'])).toMatchObject({ passed: false, status: 403 });
    expect(outcome('get', '/capabilities', ['tools:write'])).toMatchObject({ passed: true });
  });

  it('keeps routes open to callers without scopes (no token, local)', () => {
    for (const route of routes()) {
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
      const next = vi.fn();
      (route.stack[0]?.handle as (req: Request, res: Response, next: () => void) => void)({} as Request, res as unknown as Response, next);
      expect(next, route.path).toHaveBeenCalledOnce();
    }
  });

  it('checks scope before looking up the session, so a denied caller cannot tell sessions apart', () => {
    const router = createAgentRouter(null) as unknown as { params: Record<string, unknown[]> };
    expect(router.params.id ?? []).toEqual([]);
    for (const route of routes().filter((candidate) => candidate.path.includes(':id'))) {
      expect(isAccessDeclaration(route.stack[0]?.handle), route.path).toBe(true);
    }
  });
});
