/**
 * Admin: 기억에 붙은 복사본 내려받기 (#1937 spec 10.7)
 */

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Router } from 'express';
import type Database from 'better-sqlite3';
import { logger, openAttachmentDownload } from '@memento/core';
import { respondInternalError } from '../../utils/respond-internal-error.js';

/** 받는 쪽이 먼저 끊으면 스트림의 오류나, 그 신호로 끊은 읽기의 오류가 온다. 알릴 일이 아니다 */
const CLIENT_LEFT: ReadonlySet<unknown> = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'attachment_conversion_timeout']);

export function registerAdminAttachmentRoutes(router: Router, db: Database.Database | null): void {
  // 캡처 그룹을 두지 않는다. Express 가 캡처를 디코드하다 깨진 인코딩에 400 을 답하면 없는 id 의 404 와 갈린다
  router.get(/^\/attachments(?:\/.*)?$/, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!db) return res.status(503).json({ error: 'DB unavailable' });

    const client = new AbortController();
    res.once('close', () => client.abort());
    let release: (() => void) | undefined;
    try {
      const download = await openAttachmentDownload(db, req.path.slice('/attachments/'.length), client.signal);
      if (download.kind === 'not_found') return res.status(404).json({ error: 'Attachment not found' });
      if (download.kind === 'unavailable') return res.status(503).json({ error: 'Attachment store unavailable' });
      release = download.close;
      res.setHeader('Content-Type', download.mediaType);
      res.setHeader('Content-Length', download.sizeBytes);
      res.setHeader('Content-Disposition', `attachment; filename="${download.fileName}"`);
      if (req.method === 'HEAD') return res.end();
      return await pipeline(Readable.from(download.chunks(client.signal)), res);
    } catch (error) {
      if (CLIENT_LEFT.has((error as NodeJS.ErrnoException).code)) return undefined;
      if (!res.headersSent) return respondInternalError(res, 'attachment download failed', 'Internal error', error);
      logger.warn('attachment download broke off', { error: error instanceof Error ? error.message : String(error) });
      return undefined;
    } finally {
      release?.();
    }
  });
}
