import { logger } from '@memento/core';
import type { Response } from 'express';

/**
 * 결과를 받는 곳 없이 돌리는 비동기 작업(라우트 처리기, 이벤트 리스너, 백그라운드 집계)을 끝까지 받는다.
 * 작업이 던지거나 거절되면 기록하고, 응답을 아직 시작하지 않았으면 500 으로 닫는다. 시작한 응답은 건드리지 않는다.
 */
export function settleDetached(work: () => unknown, what: string, res?: Response): void {
  void Promise.resolve()
    .then(work)
    .catch((error: unknown) => {
      // 기록이 실패해도 요청은 닫히도록 응답을 먼저, 따로 한다
      try {
        if (res && !res.headersSent) res.status(500).end();
      } catch {
        // 응답을 쓸 수 없으면 더 할 수 있는 일이 없다
      }
      try {
        logger.error(what, { error: error instanceof Error ? error.message : String(error) });
      } catch {
        // 기록할 곳이 없으면 더 할 수 있는 일이 없다
      }
    });
}
