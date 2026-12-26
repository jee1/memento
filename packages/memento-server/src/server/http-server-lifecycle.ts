import { closeDatabase, logger, shutdownServices, type ServerServices } from '@memento/core';
import type Database from 'better-sqlite3';
import { deleteServerInfo, resolveServerInfoConfigDir } from './server-info.js';

type WriteDiagnostics = (type: string, payload?: Record<string, unknown>) => Promise<void>;

interface CleanupRefs {
  getDb: () => Database.Database | null;
  setDb: (v: Database.Database | null) => void;
  getServerServices: () => ServerServices | null;
  setServerServices: (v: ServerServices | null) => void;
  writeDiagnostics: WriteDiagnostics;
}

/** 서비스 정지가 이 시간 안에 안 끝나도 DB 체크포인트와 close 로 넘어간다. 컨테이너 정지 유예(30초) 안에 끝내기 위한 상한 (#1941) */
export const SERVICES_SHUTDOWN_DEADLINE_MS = 15000;

async function withDeadline(work: Promise<unknown>, ms: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), ms);
  });
  try {
    // 상한이 지난 뒤의 거절이 처리되지 않은 rejection 으로 남지 않게 로그만 남긴다
    const settled = work.then(() => 'done' as const, (error: unknown) => {
      logger.warn(`${label} 중 오류`, { error });
      return 'done' as const;
    });
    if ((await Promise.race([settled, expired])) === 'expired') {
      logger.warn(`${label} 가 ${ms}ms 안에 끝나지 않아 기다리지 않고 DB 를 닫습니다`);
    }
  } finally {
    clearTimeout(timer);
  }
}

let isCleaningUp = false;
let cleanupRegistered = false;
let shutdownStarted = false;

/** 종료 시그널 또는 uncaughtException 핸들러가 실행을 시작했으면 true. 모델 로딩 대기 중 SIGTERM 이 오면 listen 하지 않기 위해 확인한다. */
export function isShutdownStarted(): boolean {
  return shutdownStarted;
}

export function createRuntimeDiagnosticsWriter(
  getServerServices: () => ServerServices | null,
): WriteDiagnostics {
  return async (type, payload = {}) => {
    const svc = getServerServices();
    if (!svc?.runtimeDiagnosticsLogger) return;
    try {
      await svc.runtimeDiagnosticsLogger.writeEvent({
        type,
        timestamp: new Date().toISOString(),
        transport: 'http',
        ...payload,
      });
    } catch {
      return;
    }
  };
}

export async function performCleanup(refs: CleanupRefs): Promise<void> {
  if (isCleaningUp) return;
  isCleaningUp = true;

  try {
    const configDirForCleanup = resolveServerInfoConfigDir();
    try {
      await deleteServerInfo(configDirForCleanup);
    } catch {
      // ignore cleanup errors
    }

    await refs.writeDiagnostics('server_cleanup_start');

    const walCheckpointScheduler = refs.getServerServices()?.walCheckpointScheduler;
    await withDeadline(shutdownServices(refs.getServerServices()), SERVICES_SHUTDOWN_DEADLINE_MS, '서비스 정지');
    // 상한에 걸려 체크포인트 스케줄러 중지에 닿지 못했어도 전용 연결을 닫아, 아래 db.close 가 마지막 연결이 되게 한다 (#1941)
    try {
      walCheckpointScheduler?.closeDedicatedConnection();
    } catch (error) {
      logger.warn('WAL 체크포인트 전용 연결 닫기 실패', { error });
    }

    const db = refs.getDb();
    if (db) {
      closeDatabase(db);
      refs.setDb(null);
    }
    logger.info('HTTP/WebSocket MCP 서버 v2 종료');
    await refs.writeDiagnostics('server_cleanup_finish');
    refs.setServerServices(null);
  } catch (error) {
    logger.error('정리 중 오류', { error });
  } finally {
    isCleaningUp = false;
  }
}

export function registerCleanupHandlers(
  cleanupFn: () => Promise<void>,
  writeDiagnostics: WriteDiagnostics,
): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  process.on('SIGINT', async () => {
    shutdownStarted = true;
    await writeDiagnostics('server_shutdown_signal', { signal: 'SIGINT' });
    await cleanupFn();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    shutdownStarted = true;
    await writeDiagnostics('server_shutdown_signal', { signal: 'SIGTERM' });
    await cleanupFn();
    process.exit(0);
  });

  process.on('uncaughtException', async (error) => {
    shutdownStarted = true;
    logger.error('예상치 못한 오류', { error });
    await writeDiagnostics('uncaught_exception', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    await cleanupFn();
    process.exit(1);
  });
}
