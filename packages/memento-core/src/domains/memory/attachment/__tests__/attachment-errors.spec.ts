import { describe, expect, it } from 'vitest';
import { ATTACHMENT_MODULES_INSTALL_COMMAND, AttachmentError, type AttachmentErrorCode } from '../attachment-errors.js';

const ALL_CODES: AttachmentErrorCode[] = [
  'attachments_disabled',
  'attachment_bound_token_unsupported',
  'attachment_platform_unsupported',
  'attachment_inbox_missing',
  'attachment_inbox_not_responding',
  'attachment_path_not_allowed',
  'attachment_not_found',
  'attachment_unreadable',
  'attachment_too_large',
  'attachment_type_unsupported',
  'attachment_conversion_empty',
  'attachment_conversion_failed',
  'attachment_conversion_timeout',
  'attachment_busy',
  'attachment_storage_full',
];

describe('AttachmentError (spec 4.4)', () => {
  it('15 코드 모두 고정 문구를 갖고 절대 경로를 담지 않는다', () => {
    const messages = ALL_CODES.map((code) => new AttachmentError(code).message);
    expect(new Set(messages).size).toBe(15);
    for (const message of messages) expect(message).not.toMatch(/(^|\s)\/(tmp|home|app|var|usr)\//);
  });

  it('묶인 토큰 문구는 spec 4.4 와 글자 그대로 같다', () => {
    expect(new AttachmentError('attachment_bound_token_unsupported').message).toBe(
      '토큰에 묶인 연결에서는 아직 파일 첨부를 받지 않습니다. 묶이지 않은 연결(로컬 stdio 나 운영자 토큰)에서 첨부하거나, 파일 내용을 글로 옮겨 content 에 넣으십시오.',
    );
  });

  it('안내 문구를 가진 코드', () => {
    expect(new AttachmentError('attachment_path_not_allowed').message).toContain('받는 폴더 기준 상대 경로로 보내십시오');
    expect(new AttachmentError('attachment_unreadable').message).toContain('uid 1001');
    expect(new AttachmentError('attachment_conversion_empty').message).toContain('description 에 무엇이 보이는지 적어 다시 보내십시오');
    expect(new AttachmentError('attachment_inbox_not_responding').message).toContain('다시 보내십시오');
  });

  it('limit, 순번, 설치 안내를 싣는다', () => {
    const tooLarge = new AttachmentError('attachment_too_large', { limit: 'bytes', attachmentIndex: 2 });
    expect([tooLarge.code, tooLarge.limit, tooLarge.attachmentIndex, tooLarge.name]).toEqual([
      'attachment_too_large',
      'bytes',
      2,
      'AttachmentError',
    ]);
    const unsupported = new AttachmentError('attachment_type_unsupported', { detail: ATTACHMENT_MODULES_INSTALL_COMMAND });
    expect(unsupported.message.endsWith(ATTACHMENT_MODULES_INSTALL_COMMAND)).toBe(true);
    expect(ATTACHMENT_MODULES_INSTALL_COMMAND).toContain('pdfjs-dist@6.5.438');
  });
});
