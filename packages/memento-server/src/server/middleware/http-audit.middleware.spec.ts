import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { AuditHashChainMigration, AuditHashChainService } from '@memento/core';

import {
  createHttpAuditMiddleware,
  exemptFromAuditChain,
  extractHttpAuditToolName,
  resolveHttpAuditKeyId,
  type HttpAuditEntry,
} from './http-audit.middleware.js';

function createMockResponse(): Response & EventEmitter {
  const res = new EventEmitter() as Response & EventEmitter;
  res.statusCode = 200;
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res;
  }) as Response['status'];
  res.json = vi.fn(() => res) as Response['json'];
  return res;
}

describe('createHttpAuditMiddleware', () => {
  let tempDir: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  it('prefers X-Memento-Agent-Id over X-Agent-Id for agent_id field', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const logPath = join(tempDir, 'audit-memento-agent.jsonl');

    const middleware = createHttpAuditMiddleware({ logPath });
    const req = {
      baseUrl: '/tools',
      path: '/recall',
      originalUrl: '/tools/recall',
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-key',
        'x-memento-agent-id': 'memento-agent-a',
        'x-agent-id': 'legacy-agent',
      },
      body: { query: 'test' },
    } as Request;
    const res = createMockResponse();
    const next = vi.fn<Parameters<NextFunction>, ReturnType<NextFunction>>();

    middleware(req, res, next);
    res.status(200);
    res.emit('finish');

    await vi.waitFor(async () => {
      const raw = await readFile(logPath, 'utf8');
      expect(raw.trim()).not.toBe('');
    });

    const entry = JSON.parse((await readFile(logPath, 'utf8')).trim().split('\n')[0]!);
    expect(entry.agent_id).toBe('memento-agent-a');
  });

  it('writes a JSONL audit line with the expected field contract on finish', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const logPath = join(tempDir, 'audit.jsonl');

    const middleware = createHttpAuditMiddleware({ logPath });
    const req = {
      baseUrl: '/tools',
      path: '/remember',
      originalUrl: '/tools/remember',
      method: 'POST',
      headers: {
        authorization: 'Bearer test-admin-key',
        'x-agent-id': 'agent-42',
      },
      body: {
        owner_id: 'owner-1',
        content: 'hello',
      },
      programmaticAuth: {
        keyId: 'key-662',
      },
    } as Request;
    const res = createMockResponse();
    const next = vi.fn<Parameters<NextFunction>, ReturnType<NextFunction>>();

    middleware(req, res, next);
    expect(next).toHaveBeenCalledOnce();

    res.status(201);
    res.emit('finish');

    await vi.waitFor(async () => {
      const raw = await readFile(logPath, 'utf8');
      expect(raw.trim()).not.toBe('');
    });

    const raw = await readFile(logPath, 'utf8');
    const entry = JSON.parse(raw.trim()) as HttpAuditEntry;

    expect(entry).toEqual({
      ts: expect.any(String),
      key_id: 'key-662',
      route: '/tools/remember',
      tool: 'remember',
      owner_id: 'owner-1',
      agent_id: 'agent-42',
      latency_ms: expect.any(Number),
      status: 201,
    });
    expect(new Date(entry.ts).toString()).not.toBe('Invalid Date');
  });

  it('adds a metadata-only hash-chain record without storing request content', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AuditHashChainMigration().up(db);
    const middleware = createHttpAuditMiddleware({ logPath: join(tempDir, 'audit.jsonl'), database: db });
    const req = {
      baseUrl: '/tools', path: '/remember', originalUrl: '/tools/remember', method: 'POST',
      headers: { authorization: 'Bearer test-admin-key' },
      body: { owner_id: 'owner-1', content: 'must not be audited' },
      programmaticAuth: { keyId: 'key-662' },
    } as Request;
    const res = createMockResponse();

    middleware(req, res, vi.fn());
    res.status(201);
    res.emit('finish');

    await vi.waitFor(() => {
      expect(new AuditHashChainService(db).list()).toHaveLength(1);
    });
    expect(new AuditHashChainService(db).list()[0]).toMatchObject({
      transport: 'mcp_http', action: 'write', evidenceMode: 'metadata_only', toolArgsState: 'omitted',
    });
    expect(JSON.stringify(new AuditHashChainService(db).list())).not.toContain('must not be audited');
    db.close();
  });

  it('records the tool audit action from the declared access, not from the tool name', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AuditHashChainMigration().up(db);
    const middleware = createHttpAuditMiddleware({ logPath: join(tempDir, 'audit.jsonl'), database: db });
    const expected = { memory_injection: 'read', search_local: 'read', wipe_memory: 'delete', remember: 'write' } as const;
    for (const tool of Object.keys(expected)) {
      const req = {
        baseUrl: '/tools', path: `/${tool}`, originalUrl: `/tools/${tool}`, method: 'POST',
        headers: {}, body: {}, programmaticAuth: { keyId: 'key-scope' },
      } as unknown as Request;
      const res = createMockResponse();
      middleware(req, res, vi.fn());
      res.status(200);
      res.emit('finish');
    }

    await vi.waitFor(() => {
      expect(new AuditHashChainService(db).list()).toHaveLength(4);
    });
    const actions = Object.fromEntries(new AuditHashChainService(db).list().map((row) => [row.toolOrEndpoint, row.action]));
    expect(actions).toMatchObject(expected);
    db.close();
  });

  it('keeps the JSONL line but writes no hash-chain row for a response marked exempt (#1776)', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const logPath = join(tempDir, 'audit.jsonl');
    const db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AuditHashChainMigration().up(db);
    const middleware = createHttpAuditMiddleware({ logPath, database: db });
    const req = {
      baseUrl: '', path: '/mcp', originalUrl: '/mcp', method: 'GET',
      headers: { authorization: 'Bearer test-key' },
      programmaticAuth: { keyId: 'key-1776' },
    } as Request;
    const res = createMockResponse();
    res.locals = {};

    middleware(req, res, vi.fn());
    exemptFromAuditChain(res);
    res.status(405);
    res.emit('finish');

    await vi.waitFor(async () => {
      expect((await readFile(logPath, 'utf8')).trim().split('\n')).toHaveLength(1);
    });
    const entry = JSON.parse((await readFile(logPath, 'utf8')).trim()) as HttpAuditEntry;
    expect(entry).toMatchObject({ route: '/mcp', status: 405 });
    expect(new AuditHashChainService(db).list()).toHaveLength(0);
    db.close();
  });

  it.each([
    [401, 'denied'],
    [405, 'failure'],
    [500, 'failure'],
  ])('keeps a hash-chain row for an unmarked %i response (#1776)', async (status, resultStatus) => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const db = new Database(':memory:');
    db.exec('CREATE TABLE memory_item (id TEXT PRIMARY KEY)');
    await new AuditHashChainMigration().up(db);
    const middleware = createHttpAuditMiddleware({ logPath: join(tempDir, 'audit.jsonl'), database: db });
    const req = {
      baseUrl: '', path: '/other', originalUrl: '/other', method: 'GET',
      headers: { authorization: 'Bearer test-key' },
      programmaticAuth: { keyId: 'key-1776' },
    } as Request;
    const res = createMockResponse();
    res.locals = {};

    middleware(req, res, vi.fn());
    res.status(status);
    res.emit('finish');

    await vi.waitFor(() => {
      expect(new AuditHashChainService(db).list()).toHaveLength(1);
    });
    expect(new AuditHashChainService(db).list()[0]).toMatchObject({ resultStatus });
    db.close();
  });

  it('skips logging when shouldAudit returns false', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const logPath = join(tempDir, 'audit.jsonl');

    const middleware = createHttpAuditMiddleware({
      logPath,
      shouldAudit: () => false,
    });
    const req = {
      baseUrl: '/',
      path: '/health',
      originalUrl: '/health',
      headers: {},
    } as Request;
    const res = createMockResponse();
    const next = vi.fn<Parameters<NextFunction>, ReturnType<NextFunction>>();

    middleware(req, res, next);
    res.emit('finish');

    await expect(readFile(logPath, 'utf8')).rejects.toThrow();
  });
});

describe('resolveHttpAuditKeyId', () => {
  it('prefers programmaticAuth.keyId when present', () => {
    const req = {
      headers: { authorization: 'Bearer secret' },
      programmaticAuth: { keyId: 'managed-key' },
    } as Request;

    expect(resolveHttpAuditKeyId(req)).toBe('managed-key');
  });

  it('hashes bearer credentials when programmaticAuth is absent', () => {
    const req = {
      headers: { authorization: 'Bearer secret-token' },
    } as Request;

    expect(resolveHttpAuditKeyId(req)).toHaveLength(12);
    expect(resolveHttpAuditKeyId(req)).not.toBe('legacy-key');
  });

  it('returns legacy-key for non-bearer Authorization headers', () => {
    const req = {
      headers: { authorization: 'Basic abc' },
    } as Request;

    expect(resolveHttpAuditKeyId(req)).toBe('legacy-key');
  });
});

describe('extractHttpAuditToolName', () => {
  it('extracts tool name from mounted /tools routes', () => {
    const req = {
      baseUrl: '/tools',
      path: '/recall',
      originalUrl: '/tools/recall',
    } as Request;

    expect(extractHttpAuditToolName(req)).toBe('recall');
  });

  it('records a malformed percent escape as sent', () => {
    const mounted = { baseUrl: '/tools', path: '/%E0%A4%A', originalUrl: '/tools/%E0%A4%A' } as Request;
    const unmounted = { baseUrl: '', path: '/tools/%E0%A4%A', originalUrl: '/tools/%E0%A4%A' } as Request;

    expect(extractHttpAuditToolName(mounted)).toBe('%E0%A4%A');
    expect(extractHttpAuditToolName(unmounted)).toBe('%E0%A4%A');
    expect(extractHttpAuditToolName({ baseUrl: '/tools', path: '/rec%61ll' } as Request)).toBe('recall');
  });
});

describe('createHttpAuditMiddleware finish listener', () => {
  it('writes a failed audit record to stderr and lets the response finish', () => {
    const middleware = createHttpAuditMiddleware({ logPath: join(tmpdir(), `audit-finish-${process.pid}.jsonl`) });
    const req = { baseUrl: '/tools', path: '/recall', originalUrl: '/tools/recall', method: 'POST', headers: {} } as Request;
    Object.defineProperty(req, 'body', { get: () => { throw new Error('body unreadable'); } });
    const res = createMockResponse();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      middleware(req, res, vi.fn());
      expect(() => res.emit('finish')).not.toThrow();
      expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain('failed to record request');
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('도구 마운트 경로의 대소문자', () => {
  it.each(['/TOOLS/forget', '/Tools/forget', '/tools/forget'])('%s 요청의 감사 행은 도구 이름과 action 이 같다', async path => {
    const { default: express } = await import('express');
    const dir = await mkdtemp(join(tmpdir(), 'memento-http-audit-'));
    const db = new Database(':memory:');
    await new AuditHashChainMigration().up(db);
    const app = express();
    app.use('/tools', createHttpAuditMiddleware({ logPath: join(dir, 'audit.jsonl'), database: db }), (_req, res) => {
      res.json({ ok: true });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address() as import('node:net').AddressInfo;

    await (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST' })).text();

    await vi.waitFor(() => {
      expect(db.prepare('SELECT tool_or_endpoint, action FROM audit_log').get())
        .toEqual({ tool_or_endpoint: 'forget', action: 'delete' });
    });
    server.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
});
