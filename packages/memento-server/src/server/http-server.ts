#!/usr/bin/env node
/**
 * HTTP/WebSocket 기반 MCP 서버 v2
 * 모듈화된 구조로 새로 구현
 */

import {
  agentAttachmentLocations,
  AgentContextInjectionService,
  AgentContextRecallService,
  canonicalizeHttpBindHostForListen,
  createMementoCore,
  DOCTOR_REPORT_HINT,
  expandHomeDirPath,
  formatHttpBindHostForUrl,
  getBatchScheduler,
  getSlowSearchStats,
  evaluateMementoHttpSecurityStartup,
  getVectorSearchEngine,
  initAttachmentsAtBoot,
  isHttpBindHostRemotelyReachable,
  logger,
  mementoConfig,
  MementoHttpSecurityStartupError,
  SqliteHybridAgentContextSource,
  validateConfig,
  warmUpLocalEmbeddingModel,
  type ServerServices,
} from '@memento/core';
import { isDirectRun } from '@memento/core/shared/utils/is-direct-run.js';
import Database from 'better-sqlite3';
import cors from 'cors';
import express from 'express';
import { existsSync, readFileSync } from 'fs';
import helmet from 'helmet';
import { createServer, type Server } from 'http';
import { createRequire } from 'module';
import { optionalEnvNumber } from './optional-env-number.js';
import { join } from 'path';
import {
  injectReviewQueueBootIntoDashboardHtml,
  resolveReviewQueueDashboardBootFromEnv
} from './review-queue-dashboard-boot.js';
import { WebSocketServer } from 'ws';
import packageJson from '../../package.json' with { type: 'json' };
import { deleteServerInfo, readServerInfo, resolveServerInfoConfigDir,writeServerInfo } from './server-info.js';
import { resolveStaticRoot } from './static-root.js';
import { createSessionStore,type SessionStore } from './auth/session-store.js';
import { createAdminRouter } from './routes/admin.routes.js';
import { createAgentRouter } from './routes/agent.routes.js';
import { createAuditRouter } from './routes/audit.routes.js';
import { createApiRouter } from './routes/api.routes.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createMcpRouter,type SSETransport } from './routes/mcp.routes.js';
import { createMaintenanceRouter } from './routes/maintenance.routes.js';
import { createQualityRouter } from './routes/quality.routes.js';
import { createToolsRouter } from './routes/tools.routes.js';
import { subscribeAnchorMapBroadcast, type AnchorMapSubscribers } from './handlers/anchor-map.handler.js';
import { createApiTokenRegistry } from './auth/api-token-registry.js';
import {
  createAdminAuthMiddleware,
  createAdminRateLimitMiddleware,
  createAgentRateLimitMiddleware,
  createAuthFailureRateLimitMiddleware,
  createMcpRateLimitMiddleware,
  createHttpAuditMiddleware,
  createStrictAuditCoverageMiddleware,
  createOwnerScopeMiddleware,
  createProgrammaticAuthMiddleware,
  resolveAuthenticatedToken,
  createServiceInjector,
  createSessionAuthMiddleware,
  resolveCallerMiddleware,
  createToolsRateLimitMiddleware,
  resolveTrustProxySetting,
  DASHBOARD_SESSION_COOKIE_NAME,
  errorHandler
} from './middleware/index.js';
import {
  createRuntimeDiagnosticsWriter,
  isShutdownStarted,
  performCleanup,
  registerCleanupHandlers,
} from './http-server-lifecycle.js';
import { createWebSocketVerifyClient, setupWebSocketServer } from './http-server-websocket.js';
import { rejectDeepJsonBody } from './utils/json-depth.js';

// 전역 변수 (서비스는 serverServices로만 접근)
let db: Database.Database | null = null;
let serverServices: ServerServices | null = null;
let adminSessionStore: SessionStore | null = null;
let ownsCore = true;

export type HttpServerDependencies = {
  database: Database.Database;
  serverServices: ServerServices;
};

const transports: Record<string, SSETransport> = {};

type TestDependencies = {
  database: Database.Database | null;
  serverServices?: ServerServices | null;
  searchEngine?: ServerServices['searchEngine'];
  hybridSearchEngine?: ServerServices['hybridSearchEngine'];
  embeddingService?: ServerServices['embeddingService'];
};

function setTestDependencies(_deps: TestDependencies): void {
  db = _deps.database ?? null;
  if (_deps.serverServices !== undefined) {
    serverServices = _deps.serverServices ?? null;
  } else if (
    _deps.searchEngine != null &&
    _deps.hybridSearchEngine != null &&
    _deps.embeddingService != null
  ) {
    serverServices = {
      searchEngine: _deps.searchEngine,
      hybridSearchEngine: _deps.hybridSearchEngine,
      embeddingService: _deps.embeddingService
    } as ServerServices;
  }
}

const writeRuntimeDiagnosticsEvent = createRuntimeDiagnosticsWriter(() => serverServices);

const staticRoot = resolveStaticRoot();

// Express 앱 생성
const app = express();

// 프록시 신뢰 설정 (#1161): 미설정이면 Express 기본값 false 를 유지해 X-Forwarded-For 를
// 무시한다. 헤더를 신뢰하는 순간 rate limit 키를 위조할 수 있으므로 기본으로 켜지 않는다.
const trustProxy = resolveTrustProxySetting();
if (trustProxy.warning) {
  logger.warn(trustProxy.warning);
}
if (trustProxy.setting !== undefined) {
  app.set('trust proxy', trustProxy.setting);
  logger.info('trust proxy 설정 적용', { trustProxy: trustProxy.setting });
}
const server = createServer(app);

// HTTP 보안 헤더 (FR-005/FR-006): 모든 응답에 OWASP 최소 보안 헤더 추가
// D3.js는 npm 의존성에서 직접 서빙하므로 scriptSrc는 'self'만 허용한다 (#874)
// frameguard: 대시보드가 동일 출처에서 /graph 를 iframe으로 포함하므로 SAMEORIGIN (외부 도메인 임베드 방지)
// frame-src: dashboard.html 의 Memory Graph 탭 iframe 허용
app.use(helmet({
  frameguard: { action: 'sameorigin' },
  referrerPolicy: { policy: 'no-referrer' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'self'"]
    }
  }
}));

// 미들웨어 설정: CORS는 corsAllowedOrigins로 제한 (비어 있으면 크로스 오리진 미허용)
const corsOrigins = mementoConfig.corsAllowedOrigins;
app.use(cors({
  origin: corsOrigins.length > 0
    ? corsOrigins
    : (_orig: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => cb(null, false),
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'X-API-Key', 'X-Memento-Caller']
}));
// DoS 완화: body 제한 1MB (리뷰 S4). 운영 시 rate limiting(예: express-rate-limit) 적용 권장.
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(rejectDeepJsonBody);

// D3는 CDN(d3js.org) 대신 설치된 npm 패키지에서 서빙한다. CDN 링크는 인터넷이 없으면
// Anchor Map·Memory Graph가 아예 렌더되지 않게 했고, CSP에 외부 출처를 열어야 했다 (#874).
// d3의 exports 맵은 "." 만 노출하므로 dist 하위를 직접 resolve 할 수 없다("umd" 조건은
// require.resolve로 고를 수 없다). 진입점에서 패키지 루트로 거슬러 올라가 UMD 번들을 찾는다.
function resolveD3Bundle(): string | null {
  try {
    const entry = createRequire(import.meta.url).resolve('d3');
    const bundle = join(entry, '..', '..', 'dist', 'd3.min.js');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- d3 패키지 내부 고정 경로
    return existsSync(bundle) ? bundle : null;
  } catch {
    return null;
  }
}

const d3BundlePath = resolveD3Bundle();
if (!d3BundlePath) {
  logger.warn('d3 번들을 찾지 못했습니다. Anchor Map/Memory Graph가 렌더되지 않습니다.');
}
app.get('/static/vendor/d3.v7.min.js', (_req, res) => {
  if (!d3BundlePath) {
    res.status(404).type('text/plain').send('d3 bundle not found');
    return;
  }
  res.type('application/javascript');
  res.sendFile(d3BundlePath);
});

// Static 파일 서빙 (대시보드 및 UI 리소스)
app.use('/static', express.static(staticRoot));

// 기본 API 엔드포인트
app.get('/health', (_req, res) => {
  res.json({
    status: 'healthy',
    server: mementoConfig.serverName,
    version: mementoConfig.serverVersion,
    database: db ? 'connected' : 'disconnected',
    slow_search: getSlowSearchStats(),
    timestamp: new Date().toISOString()
  });
});

// WebSocket 클라이언트 관리 (Anchor Map 업데이트용)
const anchorMapSubscribers: AnchorMapSubscribers = new Map();

// 앵커 변경 → Anchor Map 브로드캐스트 구독 해제 함수 (#866)
let unsubscribeAnchorMapBroadcast: (() => void) | null = null;

// 라우터 등록 (서비스 초기화 후 업데이트됨)
let toolsRouter: express.Router | null = null;
let adminRouter: express.Router | null = null;
let apiRouter: express.Router | null = null;
let mcpRouter: express.Router | null = null;
let authRouter: express.Router | null = null;

const DASHBOARD_SESSION_IDLE_TTL_MS = 15 * 60 * 1000;
const DASHBOARD_SESSION_ABSOLUTE_TTL_MS = 8 * 60 * 60 * 1000;

const HTTP_AUTH_TRUST_MODEL_NOTICE =
  'HTTP trust model: /auth/session starts the browser-session cookie flow; /admin and /api require a browser session; /api/v1/quality and /api/v1/maintenance require admin:destructive scope; /api/v1/agent, /tools, /mcp, and /messages require tools:invoke scope, or tools:read and/or tools:write as each tool and agent route declares (Authorization Bearer or X-API-Key).';
const HTTP_AUTH_MISSING_ADMIN_KEY_WARNING =
  'No programmatic API tokens configured: /api/v1/quality, /api/v1/maintenance, /api/v1/agent, /tools, /mcp, and /messages fail closed with 401 until MEMENTO_API_TOKENS is set (ADMIN_API_KEY only signs in the dashboard, #1241).';

/** MCP 라우터와 같은 Express 매칭(대소문자 무시)으로 인증을 거는 경로. 정규식으로 따로 고르면 /MCP 가 빠진다. */
const MCP_PROGRAMMATIC_PATHS = ['/mcp', '/messages'];
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * 브라우저가 보낸 Origin 은 루프백이거나 CORS 허용 목록에 있어야 한다 (MCP 스펙의 DNS rebinding 방어).
 * rebinding 은 Origin 과 Host 를 같이 공격자 도메인으로 만들므로 Host 와 비교하지 않는다.
 * Origin 이 없는 요청(CLI·에이전트 클라이언트)은 통과한다.
 */
function isAllowedMcpOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  if (mementoConfig.corsAllowedOrigins.includes(origin)) return true;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

const mcpOriginGuard: express.RequestHandler = (req, res, next) => {
  if (isAllowedMcpOrigin(req.get('origin'))) return void next();
  res.status(403).json({
    error: 'Forbidden',
    message: 'Origin is not allowed for MCP endpoints. Add it to CORS_ALLOWED_ORIGINS.',
    timestamp: new Date().toISOString(),
  });
};

export function getHttpAuthTrustModelNotice(): string {
  return HTTP_AUTH_TRUST_MODEL_NOTICE;
}

export function getHttpAuthMissingAdminKeyWarning(): string {
  return HTTP_AUTH_MISSING_ADMIN_KEY_WARNING;
}

// 대시보드 라우트: Review Queue 폴링 부트를 환경 변수 기준으로 인라인 주입 (#274)
app.get('/dashboard', (_req, res) => {
  const dashboardPath = join(staticRoot, 'dashboard.html');
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- staticRoot 하위 고정 파일 dashboard.html
    const raw = readFileSync(dashboardPath, 'utf8');
    const boot = resolveReviewQueueDashboardBootFromEnv();
    const html = injectReviewQueueBootIntoDashboardHtml(raw, boot);
    res.type('html').send(html);
  } catch (err) {
    logger.error('대시보드 파일 로드 실패', { error: err });
    res.status(404).send('Dashboard not found');
  }
});

// 기억 관계 그래프 뷰 (009-memory-graph-view)
app.get('/graph', (_req, res) => {
  res.sendFile('graph.html', { root: staticRoot }, (err) => {
    if (err) {
      logger.error('그래프 파일 로드 실패', { error: err });
      res.status(404).send('Graph view not found');
    }
  });
});

async function initializeCoreServices(): Promise<{
  database: Database.Database;
  services: ServerServices;
}> {
  if (db && serverServices) {
    return { database: db, services: serverServices };
  }
  const core = await createMementoCore({
    dbPath: expandHomeDirPath(process.env.DB_PATH ?? mementoConfig.dbPath)
  });
  db = core.db;
  serverServices = core.services;
  return { database: core.db, services: core.services };
}

function setupMiddleware(database: Database.Database, services: ServerServices): void {
  getVectorSearchEngine().initialize(database);
  app.use(createServiceInjector(services, database));
  adminSessionStore = createSessionStore({
    idleTtlMs: DASHBOARD_SESSION_IDLE_TTL_MS,
    absoluteTtlMs: DASHBOARD_SESSION_ABSOLUTE_TTL_MS
  });
}

function createContextInjectionService(
  database: Database.Database,
  services: ServerServices,
): AgentContextInjectionService {
  return new AgentContextInjectionService({
    recallService: new AgentContextRecallService({
      sources: [
        new SqliteHybridAgentContextSource({
          db: database,
          hybridSearchEngine: services.hybridSearchEngine,
        }),
      ],
      attachmentLocations: agentAttachmentLocations(database),
    }),
    timeoutMs: optionalEnvNumber('MEMENTO_AGENT_INJECTION_TIMEOUT_MS'),
  });
}

function createAllRouters(database: Database.Database, services: ServerServices): void {
  toolsRouter = createToolsRouter(database, services);

  // 재초기화 시 리스너가 쌓이지 않도록 이전 구독을 먼저 끊는다 (#866)
  unsubscribeAnchorMapBroadcast?.();
  unsubscribeAnchorMapBroadcast = subscribeAnchorMapBroadcast(
    services.anchorManager ?? null,
    () => db,
    () => serverServices,
    anchorMapSubscribers
  );
  adminRouter = createAdminRouter(database, services);
  apiRouter = createApiRouter(database, services);
  authRouter = createAuthRouter({
    expectedKey: mementoConfig.adminApiKey,
    store: adminSessionStore!,
    cookieName: DASHBOARD_SESSION_COOKIE_NAME,
    secureCookie: process.env.NODE_ENV === 'production'
  });
  mcpRouter = createMcpRouter(database, services, transports);

  const qualityRouter = createQualityRouter(database);
  const maintenanceRouter = createMaintenanceRouter(database, services);
  const agentRouter = createAgentRouter(database, {
    retentionDays: optionalEnvNumber('MEMENTO_AGENT_OBSERVATION_RETENTION_DAYS'),
    abandonedTtlMs: optionalEnvNumber('MEMENTO_AGENT_SESSION_ABANDONED_TTL_MS'),
    contextInjectionService: createContextInjectionService(database, services),
    initialInjectionTokenBudget: optionalEnvNumber('MEMENTO_AGENT_INITIAL_INJECTION_TOKEN_BUDGET'),
    serverServices: services,
    registerSessionSweep: sweep => getBatchScheduler().setAgentSessionSweep(sweep),
  });

  const auditRouter = createAuditRouter(database);
  registerRoutes(database, qualityRouter, maintenanceRouter, agentRouter, auditRouter);
}

function registerRoutes(
  database: Database.Database,
  qualityRouter: express.Router,
  maintenanceRouter: express.Router,
  agentRouter: express.Router,
  auditRouter: express.Router,
): void {
  const browserSessionAuth = createSessionAuthMiddleware({
    store: adminSessionStore!,
    cookieName: DASHBOARD_SESSION_COOKIE_NAME
  });
  const tokenRegistry = createApiTokenRegistry(mementoConfig.apiTokens);
  const adminAuth = createAdminAuthMiddleware(tokenRegistry);
  const programmaticAuth = createProgrammaticAuthMiddleware({
    registry: tokenRegistry,
    anyOfScopes: ['tools:invoke', 'tools:read', 'tools:write'],
  });
  const ownerScopeMiddleware = createOwnerScopeMiddleware();
  const agentProgrammaticAuth = createProgrammaticAuthMiddleware({
    registry: tokenRegistry,
    anyOfScopes: ['tools:invoke', 'tools:read', 'tools:write'],
    errorFormat: 'agent',
  });
  const mcpProgrammaticAuth: express.RequestHandler = (req, res, next) => {
    if (req.method === 'OPTIONS') return void next();
    programmaticAuth(req, res, next);
  };

  const toolsRateLimit = createToolsRateLimitMiddleware();
  const adminRateLimit = createAdminRateLimitMiddleware();
  const mcpRateLimit = createMcpRateLimitMiddleware();
  const agentRateLimit = createAgentRateLimitMiddleware();
  const authFailureRateLimit = createAuthFailureRateLimitMiddleware();
  const httpAudit = createHttpAuditMiddleware({ database });
  const adminHttpAudit = createHttpAuditMiddleware({ database, transport: 'http_admin' });
  const strictToolsAudit = createStrictAuditCoverageMiddleware({ database });
  const strictAdminAudit = createStrictAuditCoverageMiddleware({ database, transport: 'http_admin' });

  // 버킷 limiter 는 검증된 신원으로 키를 만들도록 인증 뒤에 둔다. 인증 실패는 여기서 IP 로 센다.
  app.use(['/tools', '/auth', '/admin', '/api', ...MCP_PROGRAMMATIC_PATHS], authFailureRateLimit);
  app.use(
    '/tools',
    httpAudit,
    programmaticAuth,
    toolsRateLimit,
    strictToolsAudit,
    resolveCallerMiddleware,
    ownerScopeMiddleware,
    toolsRouter!,
  );
  app.use('/auth', adminRateLimit, authRouter!);
  app.use('/admin', browserSessionAuth, adminRateLimit, adminRouter!);
  app.use('/api/v1/quality', adminHttpAudit, adminAuth, adminRateLimit, strictAdminAudit, qualityRouter, (_req, res) => {
    res.status(404).json({ error: 'Not Found', message: 'Quality API route not found.' });
  });
  app.use('/api/v1/maintenance', adminHttpAudit, adminAuth, adminRateLimit, strictAdminAudit, maintenanceRouter, (_req, res) => {
    res.status(404).json({ error: 'Not Found', message: 'Maintenance API route not found.' });
  });
  app.use('/api/v1/audit', adminHttpAudit, adminAuth, adminRateLimit, strictAdminAudit, auditRouter, (_req, res) => {
    res.status(404).json({ error: 'Not Found', message: 'Audit API route not found.' });
  });
  app.use('/api/v1/agent', httpAudit, agentProgrammaticAuth, agentRateLimit, agentRouter);
  app.use('/api', browserSessionAuth, apiRouter!);
  app.use(MCP_PROGRAMMATIC_PATHS, mcpOriginGuard, httpAudit, mcpProgrammaticAuth, mcpRateLimit, strictToolsAudit);
  app.use('/', mcpRouter!);
  app.use(errorHandler);
}

function logEmbeddingProviderInfo(): void {
  const providerInfo: Record<string, unknown> = {
    provider: mementoConfig.embeddingProvider.toUpperCase()
  };
  if (mementoConfig.embeddingProvider === 'openai' && mementoConfig.openaiApiKey) {
    providerInfo.model = mementoConfig.openaiModel;
    providerInfo.dimensions = mementoConfig.embeddingDimensions;
  } else if (mementoConfig.embeddingProvider === 'gemini' && mementoConfig.geminiApiKey) {
    providerInfo.model = mementoConfig.geminiModel;
    providerInfo.dimensions = mementoConfig.embeddingDimensions;
  } else if (mementoConfig.embeddingProvider === 'lightweight') {
    providerInfo.model = 'lightweight-hybrid';
    providerInfo.dimensions = 512;
  }
  logger.info('임베딩 프로바이더 설정', providerInfo);
}

const EMBEDDING_WARM_UP_WAIT_MS = 10_000;

/** 모델 올리기를 바로 시작하고, 상한까지만 기다리는 함수를 돌려준다. 올리기는 상한 뒤에도 계속된다. */
function startEmbeddingWarmUp(): () => Promise<void> {
  const warmUp = warmUpLocalEmbeddingModel().catch((error: unknown) => {
    logger.warn('로컬 임베딩 모델을 미리 올리지 못했습니다. 첫 임베딩 호출이 다시 시도합니다', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  return async () => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        logger.warn(`로컬 임베딩 모델 올리기가 ${EMBEDDING_WARM_UP_WAIT_MS}ms 안에 끝나지 않아 서버를 먼저 띄웁니다`);
        resolve();
      }, EMBEDDING_WARM_UP_WAIT_MS);
    });
    await Promise.race([warmUp, limit]);
    clearTimeout(timer);
  };
}

async function initializeServer() {
  try {
    logger.info('Memento HTTP/WebSocket MCP Server 시작', { version: packageJson.version });
    logger.info('HTTP/WebSocket MCP 서버 v2 시작 중');

    const core = await initializeCoreServices();
    setupMiddleware(core.database, core.services);
    createAllRouters(core.database, core.services);

    logger.info('서비스 초기화 완료');
    await writeRuntimeDiagnosticsEvent('server_start');

    logEmbeddingProviderInfo();
    logger.info('서버 초기화 완료', {
      server: mementoConfig.serverName,
      version: mementoConfig.serverVersion,
      database: mementoConfig.dbPath
    });
  } catch (error) {
    logger.error('서버 초기화 실패', { error });
    throw error instanceof Error ? error : new Error(String(error));
  }
}

export async function cleanup() {
  await closeHttpServer();
  getBatchScheduler().setAgentSessionSweep(null);
  if (!ownsCore) return;
  await performCleanup({
    getDb: () => db,
    setDb: (v) => { db = v; },
    getServerServices: () => serverServices,
    setServerServices: (v) => { serverServices = v; },
    writeDiagnostics: writeRuntimeDiagnosticsEvent,
  });
}

// WebSocket 서버 설정
const wsTokenRegistry = () => createApiTokenRegistry(mementoConfig.apiTokens);
const wss = new WebSocketServer({
  server,
  // HTTP 본문 상한(1MB)과 맞춘다
  maxPayload: 1024 * 1024,
  verifyClient: createWebSocketVerifyClient({
    getSessionStore: () => adminSessionStore,
    getTokenRegistry: wsTokenRegistry,
    allowedOrigins: mementoConfig.corsAllowedOrigins,
  }),
});
function isSidecarPortConflict(error: unknown): boolean {
  return !ownsCore && error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
}
wss.on('error', (error) => {
  if (!isSidecarPortConflict(error)) logger.error('WebSocket 서버 오류', { error });
});
setupWebSocketServer(
  wss,
  anchorMapSubscribers,
  () => db,
  () => serverServices,
  (req) => resolveAuthenticatedToken(req, wsTokenRegistry())?.agentId,
  (req) => resolveAuthenticatedToken(req, wsTokenRegistry())?.projectId,
  (req) => resolveAuthenticatedToken(req, wsTokenRegistry())?.scopes,
);

/** Stop HTTP-owned resources without touching the shared core. */
export async function closeHttpServer(): Promise<void> {
  for (const [sessionId, transport] of Object.entries(transports)) {
    clearInterval(transport.keepAliveInterval);
    transport.res.end();
    delete transports[sessionId];
  }
  for (const client of wss.clients) client.terminate();
  unsubscribeAnchorMapBroadcast?.();
  unsubscribeAnchorMapBroadcast = null;
  anchorMapSubscribers.clear();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  adminSessionStore = null;
}

// 서버 시작
export async function startServer(deps?: HttpServerDependencies): Promise<Server> {
  // DB·스케줄러 기동 전에 설정·보안 정책을 검사해 실패 시 리소스가 남지 않게 한다.
  validateConfig();
  // sidecar 는 stdio 기동이 같은 정적 경로로 이미 검사했다. 또 하면 그 사이 멈춘 받는 폴더를 종료가 기다린다 (#2153)
  if (!deps) await initAttachmentsAtBoot({ staticRoot: () => staticRoot });

  const PORT = mementoConfig.port;
  const bindHostRaw = (mementoConfig.httpListenHost || '127.0.0.1').trim();
  const bindHostListen = canonicalizeHttpBindHostForListen(bindHostRaw);
  const bindHostForUrl = formatHttpBindHostForUrl(bindHostRaw);

  const securityDecision = evaluateMementoHttpSecurityStartup({
    httpListenHost: bindHostRaw,
    adminApiKey: mementoConfig.adminApiKey,
    apiTokens: mementoConfig.apiTokens,
    allowInsecureHttpAdmin: mementoConfig.allowInsecureHttpAdmin
  });
  if (securityDecision.violation) {
    logger.error(securityDecision.violation);
    throw new MementoHttpSecurityStartupError(securityDecision.violation);
  }
  for (const warning of securityDecision.warnings) {
    logger.warn(warning);
  }
  if (
    mementoConfig.allowInsecureHttpAdmin &&
    isHttpBindHostRemotelyReachable(bindHostRaw)
  ) {
    logger.warn(
      'MEMENTO_ALLOW_INSECURE_HTTP_ADMIN=true: Server is allowed to bind on a non-loopback address without ADMIN_API_KEY. Note: /admin and /api still require a browser session, and /api/v1/quality, /api/v1/agent, /tools, /mcp, and /messages still return 401 unless MEMENTO_API_TOKENS is set (fail-closed). Do not use in production.'
    );
  }

  // FR-003: programmatic API 토큰 미설정 시 경고 (loopback 포함 항상 emit)
  if (mementoConfig.apiTokens.length === 0) {
    logger.warn(getHttpAuthMissingAdminKeyWarning());
  }
  if (
    mementoConfig.adminApiKey &&
    [...mementoConfig.adminApiKey].some((char) => char.charCodeAt(0) > 0x7f)
  ) {
    logger.warn(
      'ADMIN_API_KEY contains non-ASCII characters: browser-based dashboard sign-in or programmatic clients may fail to send Authorization reliably (use ASCII-only keys, e.g. hex or base64url).'
    );
  }

  logger.info(getHttpAuthTrustModelNotice());

  ownsCore = deps === undefined;
  if (deps) {
    db = deps.database;
    serverServices = deps.serverServices;
  }

  try {
    // sidecar(stdio 가 띄운 HTTP)는 올리지 않는다. stdio 서버의 동작은 그대로 둔다.
    const waitForEmbeddingModel = ownsCore && mementoConfig.embeddingWarmUpEnabled ? startEmbeddingWarmUp() : undefined;
    await initializeServer();

    // 이미 리스닝 중이면 먼저 종료
    if (server.listening) {
      logger.warn('서버가 이미 리스닝 중입니다. 종료 후 재시작합니다');
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }

    // 모델을 기다리는 동안 온 종료 신호도 정리를 거치게 먼저 등록한다.
    if (ownsCore) registerCleanupHandlers(cleanup, writeRuntimeDiagnosticsEvent);
    await waitForEmbeddingModel?.();
    // 모델 로딩이 끝날 무렵 온 신호의 처리기는 아직 돌지 않았다. 한 번 양보해 먼저 돌게 한다.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // 기다리는 동안 종료가 시작됐으면 listen 하지 않는다. 열면 지운 server.json 이 다시 써진다.
    if (isShutdownStarted()) return server;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('error', onError);
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(Number(PORT), bindHostListen);
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    });
    const address = server.address();
    if (address && typeof address === 'object') {
      logger.info('서버 시작 완료', {
        http: `http://${bindHostForUrl}:${address.port}`,
        websocket: `ws://${bindHostForUrl}:${address.port}`,
        api_docs: `http://${bindHostForUrl}:${address.port}/tools`,
        health: `http://${bindHostForUrl}:${address.port}/health`
      });
      logger.info('서버 바인딩 완료', { address: address.address, port: address.port });
      const configDir = resolveServerInfoConfigDir();
      await writeServerInfo(configDir, address.port).catch((error) => {
        logger.error('server.json 기록 실패', {
          error: error instanceof Error ? error.message : String(error),
          configDir,
        });
      });
      // 쓰는 동안 종료가 시작되면 정리의 삭제가 먼저 끝나 파일이 남는다. 이 프로세스가 쓴 것만 지운다.
      if (isShutdownStarted()) {
        const info = await readServerInfo(configDir);
        if (info?.pid === process.pid && info.port === address.port) await deleteServerInfo(configDir);
      }
    }
    // 모델 이주 반복(#1729)은 HTTP 서버를 띄운 프로세스만 돈다. stdio 는 sidecar 잠금을 얻었을 때만 여기 온다.
    getBatchScheduler().startModelMigration();
    return server;
  } catch (error) {
    if (!isSidecarPortConflict(error)) {
      logger.error(`서버 시작 실패 — 리소스 정리 시도. ${DOCTOR_REPORT_HINT}`, { error });
    }
    await cleanup();
    throw error instanceof Error ? error : new Error(String(error));
  }
}

export const __test: {
  setTestDependencies: (deps: TestDependencies) => void;
  initializeServer: () => Promise<void>;
  getApp: () => express.Application;
  getServer: () => typeof server;
  getDatabase: () => Database.Database | null;
  getSearchEngine: () => ServerServices['searchEngine'];
  getHybridSearchEngine: () => ServerServices['hybridSearchEngine'];
  getEmbeddingService: () => ServerServices['embeddingService'];
} = {
  setTestDependencies,
  initializeServer,
  getApp: () => app,
  getServer: () => server,
  getDatabase: () => db,
  getSearchEngine: () => serverServices!.searchEngine,
  getHybridSearchEngine: () => serverServices!.hybridSearchEngine,
  getEmbeddingService: () => serverServices!.embeddingService
};

// 이 파일은 라이브러리 모듈이자 실행 진입점이다.
// bin `memento-dev` 와 `start:http` · `dev:http` 가 이 파일을 직접 실행한다.
// index.ts 와 같은 판별식을 쓴다 — 직접 실행일 때만 서버를 띄우고,
// index.ts 가 TRANSPORT_TYPE=sse 로 import 할 때나 테스트가 import 할 때는 띄우지 않는다.
if (isDirectRun(import.meta.url)) {
  startServer().catch((error: unknown) => {
    const err = error instanceof Error ? error : new Error(String(error));
    process.stderr.write(`\n[FATAL ERROR] Unhandled start failure: ${err.message}\n${DOCTOR_REPORT_HINT}\n`);
    process.exit(1);
  });
}
