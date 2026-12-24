import { mementoConfig } from '../../../shared/config/index.js';

/**
 * 서버 기동 때 한 번(#1937). 기능이 꺼져 있으면 아무것도 하지 않아 기존 설치의 기동과 디스크는 그대로다.
 * 받는 폴더가 안전하지 않으면 던져 기동을 멈춘다. 폴더가 응답하지 않아 확인하지 못한 것은 경고만 남긴다(#2153): 첫 첨부가 같은 검사를 다시 한다.
 * 임시 폴더 정리 실패도 기동은 막지 않는다. signal 은 기동 도중에 온 종료다.
 */
export async function initAttachmentsAtBoot(options: { staticRoot?: () => string | undefined; signal?: AbortSignal } = {}): Promise<void> {
  if (!mementoConfig.attachmentsEnabled) return;
  // 정적 경로 계산(existsSync 여러 번)도 켜졌을 때만 한다
  // 가드와 임시 폴더 모듈(fs)은 켜졌을 때만 불러온다. 꺼진 설치는 첨부 모듈을 불러오지 않는다
  const { sweepStaleTemp } = await import('./attachment-temp.js');
  // 받는 폴더가 임시 폴더와 겹치면 이 정리가 원본을 지운다. 확인하지 못했으면 첫 첨부가 확인한 뒤에 한다
  if (await isInboxVerified(options.staticRoot?.(), options.signal)) {
    try {
      await sweepStaleTemp();
    } catch {
      process.stderr.write('[CONFIG WARN] 첨부 임시 폴더를 정리하지 못했습니다. <DB 폴더>/tmp/attachments 의 소유자와 권한(0700)을 확인하십시오.\n');
    }
  }
  await warnMissingPageOcrModules();
}

/** 안전하면 true, 폴더가 응답하지 않아 모르면 경고하고 false. 안전하지 않으면 던진다 */
async function isInboxVerified(staticRoot: string | undefined, signal: AbortSignal | undefined): Promise<boolean> {
  const [{ assertAttachmentInboxSafe, namesOnlyStep }, { inboxStep }, { AttachmentError }] = await Promise.all([
    import('./attachment-path-guard.js'),
    import('./attachment-inbox-lane.js'),
    import('./attachment-errors.js'),
  ]);
  try {
    await assertAttachmentInboxSafe({ staticRoot }, (op, late) => inboxStep(op, late, signal));
    return true;
  } catch (error) {
    if (!(error instanceof AttachmentError)) throw error;
  }
  if (signal?.aborted) return false;
  await assertAttachmentInboxSafe({ staticRoot }, namesOnlyStep);
  process.stderr.write('[CONFIG WARN] 첨부 받는 폴더(MEMENTO_ATTACHMENT_INBOX_DIR)가 응답하지 않아 안전한 자리인지 확인하지 못한 채 기동합니다. 확인될 때까지 첨부를 받지 않습니다. 폴더 연결을 확인하십시오.\n');
  return false;
}

/** 쪽 글자 읽기를 켰는데 패키지가 없거나 판이 다르면 글 층만 읽는다. 조용히 빠지지 않게 기동 때 한 번 알린다 (spec 20.3) */
async function warnMissingPageOcrModules(): Promise<void> {
  if (mementoConfig.attachmentPdfOcrMaxPages === 0) return;
  const [{ resolveAttachmentModules }, { INSTALL_HINT }] = await Promise.all([
    import('./attachment-module-resolver.js'),
    import('./attachment-child-process.js'),
  ]);
  const { image, pdfium } = resolveAttachmentModules(mementoConfig.attachmentModulesDir);
  if (image && pdfium) return;
  process.stderr.write(`[CONFIG WARN] MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES 를 켰지만 필요한 패키지가 없거나 판이 달라 PDF 의 글 층만 읽습니다. ${INSTALL_HINT}\n`);
}
