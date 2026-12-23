import type Database from 'better-sqlite3';
import { logger } from '../../../shared/utils/logger.js';

const PURGE_EVERY_MS = 10 * 60_000;

export interface AttachmentStoreHandle {
  stop(): Promise<void>;
}

/**
 * DB 를 연 뒤 프로세스마다 한 번(#1937 단계 3, spec 10.6). 정리할 것이 있는지는 차례마다 본다:
 * 보관을 끈 서버가 떠 있는 동안 같은 DB 를 연 다른 프로세스가 복사본을 저장하기도 한다.
 * 배치 스케줄러에 넣지 않는다: 그것은 설정으로 꺼지고, 끈 설치에서도 복사본은 지워져야 한다.
 * 첫 정리를 기다리지 않는다. 정리 모듈(fs)은 여기서 동적으로만 불러온다
 */
export async function startAttachmentStore(db: Database.Database, everyMs = PURGE_EVERY_MS): Promise<AttachmentStoreHandle | null> {
  const { possibleStoreRoot, runAttachmentPurge } = await import('./attachment-store-purge.js');
  if (!possibleStoreRoot(db)) return null;
  const stopping = new AbortController();
  let running: Promise<void> = Promise.resolve();
  const turn = (first: boolean): void => {
    running = running.then(async () => {
      if (stopping.signal.aborted || !db.open) return;
      try {
        await runAttachmentPurge(db, { signal: stopping.signal, reportRowless: first });
      } catch (error) {
        // fs 오류 문구에는 보관 폴더의 경로가 들어 코드만 남긴다
        logger.warn('복사본 정리를 하지 못했습니다. 다음 차례에 다시 합니다', { code: String((error as { code?: unknown })?.code ?? 'unknown') });
      }
    });
  };
  turn(true);
  const timer = setInterval(() => turn(false), everyMs);
  timer.unref();
  return {
    async stop() {
      stopping.abort();
      clearInterval(timer);
      await running;
    },
  };
}
