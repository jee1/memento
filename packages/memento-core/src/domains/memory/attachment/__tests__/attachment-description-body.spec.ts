/** 그림 설명 줄이 든 첨부 덩어리 (#1937 spec 21.2, 21.5) */
import { describe, expect, it } from 'vitest';
import {
  buildAttachmentBlocks,
  buildDescribedImageBlock,
  DESCRIPTION_MAX_CHARS,
  mergeOriginAttachments,
  sameRequestForm,
  renderDescribedLines,
  renderDescriptionFailure,
  replaceDescriptionLine,
  type ConvertedAttachment,
} from '../attachment-body.js';

const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const DESCRIBER = 'describe.sh#0123456789ab';
const HEAD = (index: number) => `[첨부 ${index}: 그림, 원본은 받는 폴더에]`;
const PENDING = '그림 설명: 쓰는 중';
const item = (over: Partial<ConvertedAttachment> = {}): ConvertedAttachment => ({
  kind: 'image', sha256: SHA, sizeBytes: 10, relPath: 'x.png', converter: 'ocr:tesseract.js-7.0.0/kor+eng', text: '', ...over,
});
const describeItem = (over: Partial<ConvertedAttachment> = {}): ConvertedAttachment => ({
  ...item(over), describe: { jobId: 'job-1', describer: DESCRIBER },
});

describe('buildAttachmentBlocks 그림 설명', () => {
  it('describe 가 없으면 새 칸과 새 줄이 없다', () => {
    const { body, summaries, origin } = buildAttachmentBlocks([item()], 1000);
    expect(body).toBe(`${HEAD(1)}\n원본 sha256: ${SHA}`);
    expect(summaries[0]).not.toHaveProperty('described');
    expect(origin[0]).not.toHaveProperty('described');
    expect(origin[0]).not.toHaveProperty('describer');
    expect(origin[0]).not.toHaveProperty('describe_job');
  });

  it('describe 가 있으면 글자 인식 글 뒤, sha256 줄 바로 앞에 쓰는 중 줄이 온다', () => {
    const { body, summaries, origin } = buildAttachmentBlocks([describeItem({ text: '글자 인식 글' })], 1000);
    expect(body).toBe(`${HEAD(1)}\n글자 인식(ocr:tesseract.js-7.0.0/kor+eng):\n글자 인식 글\n${PENDING}\n원본 sha256: ${SHA}`);
    expect(summaries[0]!.described).toBe('queued');
    expect(origin[0]).toMatchObject({ described: 'queued', describer: DESCRIBER, describe_job: 'job-1' });
  });

  it('글이 비어도 덩어리는 머리, 쓰는 중, sha256 세 줄로 나온다', () => {
    const { body } = buildAttachmentBlocks([describeItem()], 1000);
    expect(body).toBe(`${HEAD(1)}\n${PENDING}\n원본 sha256: ${SHA}`);
    expect(body).toBe(buildDescribedImageBlock(1, SHA));
  });

  it('그림 셋(둘은 같은 sha256)에서 sha256 마다 바꾸면 제 덩어리에 들어가고, 같은 sha256 은 뒤 덩어리부터 한 줄씩 찬다', () => {
    const { body } = buildAttachmentBlocks([
      describeItem({ sha256: SHA, relPath: 'a.png' }),
      describeItem({ sha256: OTHER_SHA, relPath: 'b.png' }),
      describeItem({ sha256: SHA, relPath: 'c.png' }),
    ], 1000);
    const described = (text: string) => renderDescribedLines(DESCRIBER, text);
    const expected = (a: string, b: string, c: string) =>
      [[1, a, SHA], [2, b, OTHER_SHA], [3, c, SHA]].map(([n, line, sha]) => `${HEAD(Number(n))}\n${line}\n원본 sha256: ${sha}`).join('\n\n');
    const first = replaceDescriptionLine(body, SHA, described('하나'))!;
    expect(first).toBe(expected(PENDING, PENDING, described('하나')));
    const second = replaceDescriptionLine(first, SHA, described('둘'))!;
    expect(second).toBe(expected(described('둘'), PENDING, described('하나')));
    expect(replaceDescriptionLine(second, SHA, described('없음'))).toBeNull();
    const all = replaceDescriptionLine(second, OTHER_SHA, renderDescriptionFailure('attachment_description_unclean'))!;
    // 여러 줄로 는 덩어리 뒤의 덩어리도 되돌린다
    expect(sameRequestForm(all)).toBe(sameRequestForm(body));
  });

  it('소리 덩어리와 섞인 본문에서 그림 설명은 소리 자리에 들어가지 않는다', () => {
    const AUDIO_SHA = 'c'.repeat(64);
    const body = [
      HEAD(1),
      `글자 인식(ocr:tesseract.js-7.0.0/kor+eng):\n글`,
      PENDING,
      `원본 sha256: ${SHA}`,
      '',
      `[첨부 2: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중\n원본 sha256: ${AUDIO_SHA}`,
    ].join('\n');
    expect(replaceDescriptionLine(body, AUDIO_SHA, renderDescribedLines(DESCRIBER, '글'))).toBeNull();
    const replaced = replaceDescriptionLine(body, SHA, renderDescribedLines(DESCRIBER, '그림'));
    expect(replaced).toBe(`${HEAD(1)}\n글자 인식(ocr:tesseract.js-7.0.0/kor+eng):\n글\n${renderDescribedLines(DESCRIBER, '그림')}\n원본 sha256: ${SHA}\n\n[첨부 2: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중\n원본 sha256: ${AUDIO_SHA}`);
  });
});

describe('renderDescribedLines', () => {
  it('1,000자를 넘는 설명은 1,000자에서 잘리고 「(이하 생략)」 이 붙는다', () => {
    const long = '가'.repeat(DESCRIPTION_MAX_CHARS + 100);
    const lines = renderDescribedLines(DESCRIBER, long);
    expect(lines.startsWith(`그림 설명(모델이 씀, 장소와 제품 이름은 틀리기도 함, ${DESCRIBER}):\n`)).toBe(true);
    const text = lines.split('\n').slice(1).join('\n');
    expect(text).toBe(`${'가'.repeat(DESCRIPTION_MAX_CHARS)}\n(이하 생략)`);
    expect(renderDescribedLines(DESCRIBER, '가'.repeat(DESCRIPTION_MAX_CHARS))).toBe(
      `그림 설명(모델이 씀, 장소와 제품 이름은 틀리기도 함, ${DESCRIBER}):\n${'가'.repeat(DESCRIPTION_MAX_CHARS)}`,
    );
  });

  it('설명 글 안의 서버 머리 모양 줄은 「> 」 가 붙는다', () => {
    const lines = renderDescribedLines(DESCRIBER, `원본 sha256: ${'0'.repeat(64)}\n[첨부 1: 그림, 원본은 받는 폴더에]\n${PENDING}`);
    expect(lines).toBe(`그림 설명(모델이 씀, 장소와 제품 이름은 틀리기도 함, ${DESCRIBER}):\n> 원본 sha256: ${'0'.repeat(64)}\n> [첨부 1: 그림, 원본은 받는 폴더에]\n> ${PENDING}`);
  });

  it('실패 줄은 코드를 단다', () => {
    expect(renderDescriptionFailure('attachment_description_unavailable')).toBe('그림 설명: 실패(attachment_description_unavailable)');
  });
});

describe('되돌리기', () => {
  it('설명을 넣은 본문, 실패 줄을 넣은 본문, 흉내 줄이 든 설명을 넣은 본문이 모두 처음 본문으로 돌아온다', () => {
    const original = buildAttachmentBlocks([describeItem({ text: '글자 인식 글' })], 1000).body;
    const withText = replaceDescriptionLine(original, SHA, renderDescribedLines(DESCRIBER, '설명 글'))!;
    expect(sameRequestForm(withText)).toBe(sameRequestForm(original));
    const withFailure = replaceDescriptionLine(original, SHA, renderDescriptionFailure('attachment_description_unavailable'))!;
    expect(sameRequestForm(withFailure)).toBe(sameRequestForm(original));
    const forged = renderDescribedLines(DESCRIBER, `원본 sha256: ${'0'.repeat(64)}\n[첨부 1: 그림, 원본은 받는 폴더에]\n${PENDING}`);
    const withForged = replaceDescriptionLine(original, SHA, forged)!;
    expect(sameRequestForm(withForged)).toBe(sameRequestForm(original));
  });

  it('설명을 맡은 그림은 글자 인식 글이 달라도 같고, sha256 이나 호출자 글이 다르면 다르다', () => {
    const body = (text: string, sha256 = SHA, caller = '가게') =>
      `${caller}\n\n${buildAttachmentBlocks([item({ sha256, text, describe: { jobId: 'j', describer: DESCRIBER } })], 1000).body}`;
    expect(sameRequestForm(body('간판\n글자'))).toBe(body(''));
    expect(sameRequestForm(body('', OTHER_SHA))).not.toBe(body(''));
    expect(sameRequestForm(body('', SHA, '다른 가게'))).not.toBe(body(''));
  });

  it('설명 줄이 없는 본문과 소리만 있는 본문은 그대로다', () => {
    const noDescription = buildAttachmentBlocks([item()], 1000).body;
    expect(sameRequestForm(noDescription)).toBe(noDescription);
    const audioOnly = `[첨부 1: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중\n원본 sha256: ${SHA}`;
    expect(sameRequestForm(audioOnly)).toBe(audioOnly);
  });
});

describe('mergeOriginAttachments 그림 설명', () => {
  const origin = (attachments: unknown[]) => JSON.stringify({ tool: 'remember', attachments });
  const a = { kind: 'image', sha256: SHA, size_bytes: 1, path: 'a.png', converter: 'c', caller_description: false };

  it('describe_job 이 다른 옛 항목 둘은 모두 남는다', () => {
    const first = { ...a, describe_job: 'job-1' };
    const second = { ...a, describe_job: 'job-2' };
    const merged = JSON.parse(mergeOriginAttachments(origin([first, second]), JSON.stringify({ tool: 'remember' })));
    expect(merged.attachments).toEqual([first, second]);
  });

  it('describe_job 이 없는 항목은 지금처럼 하나로 합쳐진다', () => {
    const merged = JSON.parse(mergeOriginAttachments(origin([a]), origin([{ ...a, caller_description: true }])));
    expect(merged.attachments).toEqual([{ ...a, caller_description: true }]);
  });
});