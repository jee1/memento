import { mementoConfig } from '../../../shared/config/index.js';
import { assertAttachmentInboxSafe } from './attachment-path-guard.js';
import { sweepStaleTemp } from './attachment-temp.js';

/**
 * 서버 기동 때 한 번(#1937). 기능이 꺼져 있으면 아무것도 하지 않아 기존 설치의 기동과 디스크는 그대로다.
 * 받는 폴더가 안전하지 않으면 던져 기동을 멈춘다. 임시 폴더 정리 실패는 경고만 남기고 기동은 막지 않는다.
 */
export async function initAttachmentsAtBoot(options: { staticRoot?: () => string | undefined } = {}): Promise<void> {
  if (!mementoConfig.attachmentsEnabled) return;
  // 정적 경로 계산(existsSync 여러 번)도 켜졌을 때만 한다
  await assertAttachmentInboxSafe({ staticRoot: options.staticRoot?.() });
  try {
    await sweepStaleTemp();
  } catch {
    process.stderr.write('[CONFIG WARN] 첨부 임시 폴더를 정리하지 못했습니다. <DB 폴더>/tmp/attachments 의 소유자와 권한(0700)을 확인하십시오.\n');
  }
}
