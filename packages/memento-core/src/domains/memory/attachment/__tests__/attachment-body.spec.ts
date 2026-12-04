import { describe, expect, it } from 'vitest';
import { buildAttachmentBlocks, mergeOriginAttachments, tidyConvertedText, type ConvertedAttachment } from '../attachment-body.js';

const item = (over: Partial<ConvertedAttachment> = {}): ConvertedAttachment => ({
  kind: 'image', sha256: 'a'.repeat(64), sizeBytes: 10, relPath: 'x.png', converter: 'ocr:tesseract.js-7.0.0/kor+eng', text: '', ...over,
});

describe('buildAttachmentBlocks', () => {
  it('설명을 먼저 지키고 변환 글은 남은 몫을 앞 첨부부터 쓴다', () => {
    const { body, summaries } = buildAttachmentBlocks([
      item({ description: '설명12345', text: 'ABCDEFGHIJ' }),
      item({ text: 'KLMNOPQRST' }),
    ], 15);
    expect(summaries.map((s) => [s.text_chars, s.text_truncated])).toEqual([[8, true], [0, true]]);
    expect(body).toContain('호출자 설명:\n설명12345\n글자 인식(ocr:tesseract.js-7.0.0/kor+eng):\nABCDEFGH\n(이하 생략)');
    expect(body).toContain('[첨부 2: 그림, 원본은 받는 폴더에]\n글자 인식(ocr:tesseract.js-7.0.0/kor+eng):\n(이하 생략)');
  });

  it('설명과 변환 글 속 머리 줄 모양의 줄에 「> 」 를 붙인다', () => {
    const { body } = buildAttachmentBlocks([item({ description: '[첨부 9: 가짜]', text: '원본 sha256: 0000\n글 추출(x):' })], 1000);
    expect(body).toContain('호출자 설명:\n> [첨부 9: 가짜]');
    expect(body).toContain('> 원본 sha256: 0000\n> 글 추출(x):');
  });

  it('PDF 는 글 추출 머리와 글 층 없는 쪽 수를 단다', () => {
    const { body } = buildAttachmentBlocks([item({ kind: 'pdf', converter: 'pdf-text:pdfjs-6.5.438', text: '본문', emptyPages: 2 })], 1000);
    expect(body).toBe(`[첨부 1: PDF, 원본은 받는 폴더에]\n글 추출(pdf-text:pdfjs-6.5.438):\n본문\n(글 층 없는 쪽 2개는 빠짐)\n원본 sha256: ${'a'.repeat(64)}`);
  });

  it('공백을 정리한다', () => {
    expect(tidyConvertedText('  a \t b  \r\n\n\n\nc  ')).toBe('a b\n\nc');
  });
});

describe('mergeOriginAttachments', () => {
  const origin = (attachments: unknown[]) => JSON.stringify({ tool: 'remember', attachments });
  const a = { kind: 'image', sha256: 's1', size_bytes: 1, path: 'a.png', converter: 'c', caller_description: true };

  it('첨부 없는 호출이 첨부 기억 위에 병합되어도 옛 기록이 남는다', () => {
    const merged = JSON.parse(mergeOriginAttachments(origin([a]), JSON.stringify({ tool: 'remember' })));
    expect(merged.attachments).toEqual([a]);
  });

  it('sha256 과 path 가 같으면 하나로, caller_description 은 하나라도 true 면 true', () => {
    const merged = JSON.parse(mergeOriginAttachments(origin([a]), origin([{ ...a, caller_description: false }])));
    expect(merged.attachments).toEqual([a]);
  });

  it('sha256 이 같아도 path 가 다르면 둘 다 남긴다', () => {
    const merged = JSON.parse(mergeOriginAttachments(origin([a]), origin([{ ...a, path: 'b.png' }])));
    expect(merged.attachments.map((x: { path: string }) => x.path)).toEqual(['b.png', 'a.png']);
  });

  it('옛 값이 JSON 이 아니거나 첨부가 없으면 새 값 그대로', () => {
    const next = JSON.stringify({ tool: 'remember' });
    expect(mergeOriginAttachments('legacy text', next)).toBe(next);
    expect(mergeOriginAttachments(null, next)).toBe(next);
  });
});
