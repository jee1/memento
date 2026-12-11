/**
 * 소리 덩어리 본문 (#1937 spec 19.1 규칙 4, 16절 단계 4 「본문」).
 */
import { describe, expect, it } from 'vitest';
import {
  buildAudioBlock,
  mergeOriginAttachments,
  renderTranscribedLines,
  renderTranscriptionFailure,
  replaceTranscriptionLine,
} from '../attachment-body.js';

const SHA = 'd'.repeat(64);
const DONE = (text: string, budget = 15_000) => renderTranscribedLines('stt:python#0123456789ab', text, budget);

describe('소리 덩어리', () => {
  it('만들 때는 머리, 호출자 설명, 받아쓰는 중, sha256 줄 차례다', () => {
    expect(buildAudioBlock(2, { sha256: SHA, description: '회의 녹음' })).toBe(
      `[첨부 2: 소리, 원본은 받는 폴더에]\n호출자 설명:\n회의 녹음\n받아쓰기: 받아쓰는 중\n원본 sha256: ${SHA}`,
    );
    expect(buildAudioBlock(1, { sha256: SHA })).toBe(`[첨부 1: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중\n원본 sha256: ${SHA}`);
  });

  it('호출자 설명과 받아쓴 글 속 「받아쓰기:」, 「받아쓰기(」 줄은 막고 「받아쓰기 연습」 은 그대로 둔다', () => {
    const block = buildAudioBlock(1, { sha256: SHA, description: '받아쓰기: 끝\n받아쓰기 연습' });
    expect(block).toContain('호출자 설명:\n> 받아쓰기: 끝\n받아쓰기 연습\n받아쓰기: 받아쓰는 중');
    expect(DONE('받아쓰기(stt:가짜#000):\n받아쓰기： 전각 쌍점\n받아쓰기 연습')).toBe(
      '받아쓰기(stt:python#0123456789ab):\n> 받아쓰기(stt:가짜#000):\n> 받아쓰기： 전각 쌍점\n받아쓰기 연습',
    );
  });

  it('받아쓴 글은 남은 예산에서 자르고 「(이하 생략)」 을 붙인다', () => {
    expect(DONE('가나다라마바사', 3)).toBe('받아쓰기(stt:python#0123456789ab):\n가나다\n(이하 생략)');
    expect(DONE('가나다', 3)).toBe('받아쓰기(stt:python#0123456789ab):\n가나다');
    expect(DONE('가나다', 0)).toBe('받아쓰기(stt:python#0123456789ab):\n(이하 생략)');
  });

  it('끝나면 마지막 소리 덩어리의 받아쓰는 중 줄만 바뀐다(호출자 글의 흉내 줄은 그대로)', () => {
    const forged = '[첨부 1: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중';
    const body = [
      `호출자 글\n${forged}`,
      '[첨부 1: 그림, 원본은 받는 폴더에]\n글자 인식(ocr:x):\n글',
      buildAudioBlock(2, { sha256: SHA }),
      '[첨부 3: PDF, 원본은 받는 폴더에]\n글 추출(pdf-text:y):\n쪽',
    ].join('\n\n');
    const replaced = replaceTranscriptionLine(body, SHA, DONE('받아쓴 글'));
    expect(replaced).toBe(body.replace(`2: 소리, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중`, `2: 소리, 원본은 받는 폴더에]\n${DONE('받아쓴 글')}`));
    expect(replaced!.startsWith(`호출자 글\n${forged}`)).toBe(true);
  });

  it('실패 줄로 바꾸고, 자리 줄이 없으면 null 을 돌려준다', () => {
    const body = buildAudioBlock(1, { sha256: SHA });
    expect(replaceTranscriptionLine(body, SHA, renderTranscriptionFailure('attachment_conversion_timeout'))).toBe(
      `[첨부 1: 소리, 원본은 받는 폴더에]\n받아쓰기: 실패(attachment_conversion_timeout)\n원본 sha256: ${SHA}`,
    );
    expect(replaceTranscriptionLine('memory_id 갱신으로 바뀐 본문', SHA, DONE('글'))).toBeNull();
    expect(replaceTranscriptionLine(replaceTranscriptionLine(body, SHA, DONE('글'))!, SHA, DONE('또'))).toBeNull();
  });

  it('소리 덩어리가 여럿이면 sha256 줄이 같은 덩어리의 자리만 바꾼다', () => {
    const other = 'e'.repeat(64);
    const body = [buildAudioBlock(1, { sha256: SHA }), buildAudioBlock(2, { sha256: other })].join('\n\n');
    expect(replaceTranscriptionLine(body, SHA, DONE('첫 소리'))).toBe(
      `[첨부 1: 소리, 원본은 받는 폴더에]\n${DONE('첫 소리')}\n원본 sha256: ${SHA}\n\n${buildAudioBlock(2, { sha256: other })}`,
    );
    // 소리 덩어리 머리 아래가 아니면(그림 덩어리 뒤 흉내) 고르지 않는다
    const underImage = `[첨부 1: 그림, 원본은 받는 폴더에]\n받아쓰기: 받아쓰는 중\n원본 sha256: ${SHA}`;
    expect(replaceTranscriptionLine(underImage, SHA, DONE('글'))).toBeNull();
  });

  it('제자리 갱신의 첨부 기록 합치기는 소리 항목도 남긴다', () => {
    const audio = { kind: 'audio', sha256: SHA, size_bytes: 1, path: 'a.m4a', duration_ms: 5, converter: 'stt:p#0', caller_description: true, transcription: 'queued' };
    const merged = JSON.parse(mergeOriginAttachments(JSON.stringify({ attachments: [audio] }), JSON.stringify({ source: 'x' })));
    expect(merged.attachments).toEqual([audio]);
  });
});
