export type AttachmentErrorCode =
  | 'attachments_disabled'
  | 'attachment_bound_token_unsupported'
  | 'attachment_platform_unsupported'
  | 'attachment_inbox_missing'
  | 'attachment_inbox_not_responding'
  | 'attachment_path_not_allowed'
  | 'attachment_not_found'
  | 'attachment_unreadable'
  | 'attachment_too_large'
  | 'attachment_type_unsupported'
  | 'attachment_conversion_empty'
  | 'attachment_conversion_failed'
  | 'attachment_conversion_timeout'
  | 'attachment_busy'
  | 'attachment_storage_full';

/**
 * 받아쓰기가 끝나지 못한 까닭(19.3). origin_source 와 조회에만 나온다. attachment_transcription_interrupted 는
 * remember 오류로 나가지 않는 새 코드다(받아쓰는 중 서버가 세 번 멈춤, 점유했는데 사본이 없음).
 */
export type TranscriptionErrorCode =
  | 'attachment_conversion_failed'
  | 'attachment_conversion_timeout'
  | 'attachment_conversion_empty'
  | 'attachment_transcription_interrupted';

export type DescriptionErrorCode =
  | 'attachment_description_unavailable'
  | 'attachment_description_unclean'
  | 'attachment_description_interrupted'
  | 'attachment_conversion_timeout'
  | 'attachment_conversion_failed';

/** attachment_too_large 가 어느 상한인지. audio_seconds 는 소리 길이, audio_per_call 은 한 호출의 소리 하나(19.4) */
export type AttachmentLimit = 'bytes' | 'pixels' | 'pages' | 'audio_seconds' | 'audio_per_call';

/** 실패 기록의 종류(#2110). 서버가 앞 바이트를 판별한 뒤에만 안다 */
export type AttachmentFailureKind = 'image' | 'pdf' | 'audio' | 'unknown';

/** 변환 패키지를 첨부 모듈 폴더에 설치하는 명령. 변환기 PR 이 type_unsupported 안내에 붙인다. */
export const ATTACHMENT_MODULES_INSTALL_COMMAND =
  'npm install --prefix ~/.memento/attachment-modules --ignore-scripts tesseract.js@7.0.0 @tesseract.js-data/kor@1.0.0 @tesseract.js-data/eng@1.0.0 pdfjs-dist@6.5.438 @hyzyla/pdfium@3.0.1 sharp@0.35.6';

/** 코드마다 고정한 문구. 서버의 절대 경로를 넣지 않는다(spec 4.4). */
const ATTACHMENT_ERROR_MESSAGES: Record<AttachmentErrorCode, string> = {
  attachments_disabled: '첨부 기능이 꺼져 있습니다. 운영자가 MEMENTO_ATTACHMENTS_ENABLED=true 로 켜야 합니다.',
  attachment_bound_token_unsupported:
    '토큰에 묶인 연결에서는 아직 파일 첨부를 받지 않습니다. 묶이지 않은 연결(로컬 stdio 나 운영자 토큰)에서 첨부하거나, 파일 내용을 글로 옮겨 content 에 넣으십시오.',
  attachment_platform_unsupported: 'Windows 에서는 아직 파일 첨부를 받지 않습니다.',
  attachment_inbox_missing:
    '첨부 받는 폴더가 없거나 폴더가 아닙니다. 운영자가 폴더를 만들고 MEMENTO_ATTACHMENT_INBOX_DIR 설정을 확인해야 합니다.',
  attachment_inbox_not_responding:
    '첨부 받는 폴더가 응답하지 않아 파일을 읽지 못했습니다. 기억도 만들지 않았습니다. 잠시 뒤 다시 보내십시오. 되풀이되면 운영자가 폴더 연결을 확인해야 합니다.',
  attachment_path_not_allowed:
    '첨부 받는 폴더 밖이거나 받지 않는 파일입니다(링크, 하드 링크, 일반 파일이 아닌 것). 받는 폴더 기준 상대 경로로 보내십시오.',
  attachment_not_found: '첨부 받는 폴더 안에 그 파일이 없습니다.',
  attachment_unreadable:
    '파일이나 폴더를 읽을 권한이 없습니다. docker 에서는 컨테이너 사용자(uid 1001)가 받는 폴더를 지나가고 파일을 읽도록 권한을 맞추십시오(폴더 0750, 파일 0640, group_add 권장).',
  attachment_too_large: '첨부가 상한을 넘었습니다.',
  attachment_type_unsupported: '받지 않는 형식이거나 그 변환기가 설치되지 않았습니다.',
  attachment_conversion_empty:
    '파일에서 뽑은 글이 없습니다. 그림을 볼 수 있으면 description 에 무엇이 보이는지 적어 다시 보내십시오.',
  attachment_conversion_failed: '첨부를 글로 바꾸지 못했습니다.',
  attachment_conversion_timeout: '첨부 변환이 시간 상한을 넘었습니다.',
  attachment_busy: '다른 첨부 변환이 밀려 있습니다. 잠시 뒤 다시 보내십시오.',
  attachment_storage_full: '서버 디스크가 모자라 첨부의 사본을 두지 못했습니다. 기억도 만들지 않았습니다. 운영자가 데이터 폴더의 여유를 늘린 뒤 다시 보내십시오.',
};

/** 실패 기록에는 정해진 코드만 남긴다. 목록 밖 값(오류 글 등)은 attachment_unknown (#2110) */
export function toAttachmentFailureCode(code: string): AttachmentErrorCode | 'attachment_unknown' {
  return Object.hasOwn(ATTACHMENT_ERROR_MESSAGES, code) ? (code as AttachmentErrorCode) : 'attachment_unknown';
}

export interface AttachmentErrorOptions {
  /** attachment_too_large 가 어느 상한인지 */
  limit?: AttachmentLimit;
  /** 첫 실패한 첨부의 순번(응답 attachments[].index 와 같은 기준은 호출 측이 정한다) */
  attachmentIndex?: number;
  /** 고정 문구 뒤에 붙는 안내(설치 명령 등). 경로나 자식 stderr 를 넣지 않는다. */
  detail?: string;
  kind?: AttachmentFailureKind;
}

export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode;
  readonly limit?: AttachmentLimit;
  readonly attachmentIndex?: number;
  readonly detail?: string;
  readonly kind?: AttachmentFailureKind;

  constructor(code: AttachmentErrorCode, options: AttachmentErrorOptions = {}) {
    const base = ATTACHMENT_ERROR_MESSAGES[code];
    super(options.detail ? `${base} ${options.detail}` : base);
    this.name = 'AttachmentError';
    this.code = code;
    this.limit = options.limit;
    this.attachmentIndex = options.attachmentIndex;
    this.detail = options.detail;
    this.kind = options.kind;
  }
}

/** 받는 폴더와 복사본 보관 폴더의 기동 검사 실패. 운영자가 읽는 기동 로그용이라 설정 이름과 경로를 담는다. */
export class AttachmentInboxUnsafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentInboxUnsafeError';
  }
}
