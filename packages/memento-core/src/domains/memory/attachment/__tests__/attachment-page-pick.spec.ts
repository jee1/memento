import { describe, expect, it, vi } from 'vitest';
import { dropLayerLines } from '../attachment-layer-lines.js';
import { imageCover, isOcrTarget, pickImageLines, pickReadLine, type OperatorList, type PdfOps, type ReadLine } from '../attachment-page-pick.js';

const CODES: PdfOps = {
  save: 10, restore: 11, transform: 12,
  paintFormXObjectBegin: 74, paintFormXObjectEnd: 75,
  paintImageXObject: 85, paintInlineImageXObject: 86, paintImageMaskXObject: 83,
  paintImageXObjectRepeat: 88, paintInlineImageXObjectGroup: 87, paintSolidColorImageMask: 90,
  paintImageMaskXObjectGroup: 84, paintImageMaskXObjectRepeat: 89,
};
const VIEW = [0, 0, 600, 800];

function ops(steps: Array<[number, unknown?]>): OperatorList {
  return { fnArray: steps.map(([fn]) => fn), argsArray: steps.map(([, args]) => args) };
}
const image = (): [number] => [CODES.paintImageXObject];
const cm = (m: number[]): [number, number[]] => [CODES.transform, m];

describe('imageCover: 쪽에서 그림이 덮는 넓이 비율', () => {
  it('그림이 없는 쪽은 아무것도 덮지 않는다', () => {
    expect(imageCover(ops([[CODES.save], [CODES.restore]]), VIEW, CODES)).toBe(0);
  });

  it('쪽 전체에 붙인 그림 한 장은 쪽을 통째로 덮는다', () => {
    const list = ops([[CODES.save], cm([600, 0, 0, 800, 0, 0]), image(), [CODES.restore]]);
    expect(imageCover(list, VIEW, CODES)).toBe(1);
  });

  it('쪽 절반 넓이만 그린 그림은 쪽의 4분의 1을 덮는다', () => {
    const list = ops([cm([300, 0, 0, 400, 0, 0]), image()]);
    expect(imageCover(list, VIEW, CODES)).toBe(0.25);
  });

  it('같은 자리를 두 번 그린 그림은 한 번만 센다', () => {
    const list = ops([cm([300, 0, 0, 400, 0, 0]), image(), image()]);
    expect(imageCover(list, VIEW, CODES)).toBe(0.25);
  });

  it('쪽 밖으로 나간 그림은 쪽 안에만 분수대로 덮인다', () => {
    const list = ops([cm([600, 0, 0, 800, 300, 400]), image()]);
    expect(imageCover(list, VIEW, CODES)).toBe(0.25);
  });

  it('restore 뒤에는 save 앞의 행렬로 그린다', () => {
    const list = ops([
      cm([0.5, 0, 0, 0.5, 0, 0]), [CODES.save], cm([2, 0, 0, 2, 0, 0]), [CODES.restore], cm([600, 0, 0, 800, 0, 0]), image(),
    ]);
    expect(imageCover(list, VIEW, CODES)).toBe(0.25);
  });

  it('form 안에서는 form 행렬이 현재 행렬에 곱해지고 밖으로 나오면 되돌아온다', () => {
    const list = ops([
      [CODES.paintFormXObjectBegin, [new Float32Array([0.5, 0, 0, 0.5, 0, 0]), [0, 0, 1, 1]]],
      cm([600, 0, 0, 800, 0, 0]), image(), [CODES.paintFormXObjectEnd], image(),
    ]);
    const cover = imageCover(list, VIEW, CODES);
    expect(cover).toBeGreaterThanOrEqual(0.25);
    expect(cover).toBeLessThanOrEqual(0.26);
  });

  it('쪽 원점이 0 이 아닌 쪽도 쪽 넓이 기준으로 잰다', () => {
    const list = ops([cm([600, 0, 0, 800, 100, 100]), image()]);
    expect(imageCover(list, [100, 100, 700, 900], CODES)).toBe(1);
  });

  it('같은 그림을 여러 자리에 묶은 연산은 자리마다 센다', () => {
    expect(imageCover(ops([[CODES.paintImageXObjectRepeat, ['img', 300, 400, new Float32Array([0, 0, 300, 400])]]]), VIEW, CODES)).toBe(0.5);
  });

  it('작은 그림을 묶은 연산은 그림마다의 행렬로 센다', () => {
    expect(imageCover(ops([[CODES.paintInlineImageXObjectGroup, [{}, [{ transform: [600, 0, 0, 200, 0, 0] }, { transform: [600, 0, 0, 200, 0, 200] }]]]]), VIEW, CODES)).toBe(0.5);
    expect(imageCover(ops([[CODES.paintImageMaskXObjectGroup, [[{ transform: [300, 0, 0, 800, 0, 0] }]]]]), VIEW, CODES)).toBe(0.5);
  });

  it('같은 마스크를 묶은 연산도 자리마다 센다', () => {
    expect(imageCover(ops([[CODES.paintImageMaskXObjectRepeat, [{}, 300, 0, 0, 400, [300, 400]]]]), VIEW, CODES)).toBe(0.25);
  });

  it('enough 에 닿으면 남은 연산을 보지 않는다', () => {
    const full = (): [number, number[]] => cm([600, 0, 0, 800, 0, 0]);
    const list = ops([full(), image(), cm([0, 0, 0, 0, 0, 0]), ...Array.from({ length: 3 }, image)]);
    expect(imageCover(list, VIEW, CODES, 0.05)).toBe(1);
    expect(imageCover(ops([cm([300, 0, 0, 400, 0, 0]), image(), cm([2, 0, 0, 2, 0, 0]), image()]), VIEW, CODES, 0.2)).toBe(0.25);
  });
});

describe('isOcrTarget: 글자 인식으로 읽을 쪽 고르기', () => {
  it('글 층이 없는 쪽은 그림 세기를 부르지 않고 바로 읽는다', () => {
    const cover = vi.fn(() => 0);
    expect(isOcrTarget(0, cover)).toBe(true);
    expect(cover).not.toHaveBeenCalled();
  });

  it('글 층이 짧고 그림이 넓게 덮는 쪽은 읽는다', () => {
    expect(isOcrTarget(50, () => 0.05)).toBe(true);
  });

  it('글 층이 짧아도 그림이 좁으면 읽지 않는다', () => {
    expect(isOcrTarget(50, () => 0.04)).toBe(false);
  });

  it('글 층이 긴 쪽은 그림 세기를 부르지 않고 읽지 않는다', () => {
    const cover = vi.fn(() => 1);
    expect(isOcrTarget(51, cover)).toBe(false);
    expect(cover).not.toHaveBeenCalled();
  });

  it('그림 넓이는 문턱을 넘겨 묻는다', () => {
    const seen: number[] = [];
    isOcrTarget(10, (enough) => { seen.push(enough); return 1; });
    expect(seen).toEqual([0.05]);
  });
});

describe('pickImageLines: 그림 첨부에서 읽은 줄 남기기', () => {
  /** 덩어리 신뢰도를 따로 주지 않으면 줄 신뢰도와 같다 */
  const line = (text: string, confidence: number, tokens = confidence): ReadLine => ({
    text, confidence, tokens: text.split(' ').map((part) => ({ text: part, confidence: tokens })),
  });
  const texts = (lines: ReadLine[]) => pickImageLines(lines).map((l) => l.text);

  it('믿을 만한 낱말 덩어리가 없으면 아무 줄도 남기지 않는다', () => {
    expect(texts([line('Ea ee 르.사이', 43, 89), line('ST 주 85000', 61, 80), line('»', 77)])).toEqual([]);
    expect(texts([])).toEqual([]);
  });

  it('낱말 꼴이 아닌 신뢰도 높은 한 글자는 글자가 있다는 근거가 아니다', () => {
    expect(texts([line('y', 87, 93), line('—-', 42)])).toEqual([]);
  });

  it('낱말 꼴이 없어도 글자 든 줄이 모두 믿을 만하면 남긴다', () => {
    expect(texts([line('B2', 92), line('——', 0)])).toEqual(['B2', '——']);
    expect(texts([line('B2', 92), line('x', 40)])).toEqual([]);
  });

  it('믿을 만한 낱말이 있고 낮은 줄이 적으면 신뢰도 0 인 줄까지 그대로 남긴다', () => {
    const lines = [line('배포 기록', 96), line('장보기.', 0), line('TT', 32), line('exit code 17', 89)];
    expect(texts(lines)).toEqual(['배포 기록', '장보기.', 'TT', 'exit code 17']);
  });

  it('낮은 줄이 정확히 70%면 모두 남기고, 하나 더 많으면 거른다', () => {
    const lines = (low: number) => [
      ...Array.from({ length: 90 - low }, () => line('배포 기록', 96)),
      ...Array.from({ length: low }, () => line('zq', 10)),
    ];
    expect(texts(lines(63))).toHaveLength(90);
    expect(texts(lines(64))).toHaveLength(26);
  });

  it('낮은 줄이 70%를 넘는 그림에서는 믿을 근거가 있는 줄만 남긴다', () => {
    const lines = [
      line('NO PARKING', 96),
      line('Ea ee rsa', 12),
      line('~~ ㅣ /', 8),
      line('85000 원', 39),
      line('창고 구역', 45, 30),
      line('EE NO PARKING ited', 20, 96),
      line('ST 주차', 33, 79),
      line('=r |', 22),
    ];
    expect(texts(lines)).toEqual(['NO PARKING', '창고 구역', 'EE NO PARKING ited']);
  });
});

describe('pickReadLine: 읽은 줄 남기기', () => {
  it('확신이 높으면 글 모양과 무관하게 남긴다', () => {
    expect(pickReadLine({ text: '1', confidence: 96 }, 'empty')).toBe('1');
    expect(pickReadLine({ text: '다.', confidence: 92 }, 'empty')).toBe('다.');
  });

  it('확신이 조금 낮아도 단어가 보이면 남긴다', () => {
    expect(pickReadLine({ text: '은빛마을은 해안에서', confidence: 60 }, 'empty')).toBe('은빛마을은 해안에서');
    expect(pickReadLine({ text: '23,500 282,000', confidence: 56 }, 'empty')).toBe('23,500 282,000');
    expect(pickReadLine({ text: 'Tree', confidence: 70 }, 'empty')).toBe('Tree');
  });

  it('의심스러운 읽기는 버린다', () => {
    expect(pickReadLine({ text: '으 브| = == |', confidence: 83 }, 'empty')).toBeNull();
    expect(pickReadLine({ text: 'A 소류 진스', confidence: 54 }, 'empty')).toBeNull();
    expect(pickReadLine({ text: 'Tpe— ~ 0', confidence: 2 }, 'empty')).toBeNull();
  });

  it('기호뿐인 줄은 신뢰도가 높아도 버린다', () => {
    expect(pickReadLine({ text: '=', confidence: 90 }, 'empty')).toBeNull();
    expect(pickReadLine({ text: '| —', confidence: 99 }, 'empty')).toBeNull();
  });

  it('글 층이 짧은 쪽은 낱말 꼴이 있고 신뢰도 75 이상인 줄만 남긴다', () => {
    expect(pickReadLine({ text: '마을 회관 옆 작은 전시실에는', confidence: 75 }, 'short')).toBe('마을 회관 옆 작은 전시실에는');
    expect(pickReadLine({ text: 'A 소류 A205 진스 로 을 Vid 수', confidence: 56 }, 'short')).toBeNull();
    expect(pickReadLine({ text: '투의 SE = >', confidence: 72 }, 'short')).toBeNull();
    expect(pickReadLine({ text: '유 티카 땐트는 fe] 벤 4', confidence: 64 }, 'short')).toBeNull();
    expect(pickReadLine({ text: '다.', confidence: 96 }, 'short')).toBeNull();
    expect(pickReadLine({ text: '1', confidence: 96 }, 'short')).toBeNull();
  });

  it('숫자와 단위, 날짜 줄은 낱말 꼴로 본다', () => {
    for (const text of ['5월 3일', '3만 원', '1만 2천 원', '3:30', '5/3', '0.5']) {
      expect(pickReadLine({ text, confidence: 55 }, 'empty')).toBe(text);
      expect(pickReadLine({ text, confidence: 75 }, 'short')).toBe(text);
    }
    expect(pickReadLine({ text: '3 4', confidence: 80 }, 'empty')).toBeNull();
    expect(pickReadLine({ text: '5월 3일', confidence: 54 }, 'empty')).toBeNull();
  });

  it('글 층이 짧은 쪽은 맞는 낱말이 셋 이상이면 줄 신뢰도가 낮아도 남기고 깨진 조각만 뺀다', () => {
    const tokens = [
      { text: 'ne', confidence: 12 }, { text: '넓은', confidence: 93 }, { text: '바위에서는', confidence: 90 }, { text: '여름마다', confidence: 93 },
      { text: 'AHEO|', confidence: 0 }, { text: '마을', confidence: 93 }, { text: '잔치가', confidence: 92 }, { text: '열리고', confidence: 96 },
    ];
    const line = { text: tokens.map((token) => token.text).join(' '), confidence: 68, tokens };
    expect(pickReadLine(line, 'short')).toBe('넓은 바위에서는 여름마다 마을 잔치가 열리고');
    expect(pickReadLine(line, 'empty')).toBe(line.text);
  });

  it('구한 줄에서 한글 든 덩어리와 신뢰도 70 이상 덩어리는 빼지 않는다', () => {
    const tokens = [{ text: '안내', confidence: 75 }, { text: '넓은', confidence: 93 }, { text: '바위에서는', confidence: 0 }, { text: '여름마다', confidence: 93 }, { text: '29', confidence: 65 }, { text: '2024', confidence: 88 }];
    expect(pickReadLine({ text: tokens.map((token) => token.text).join(' '), confidence: 70, tokens }, 'short')).toBe('안내 넓은 바위에서는 여름마다 2024');
  });

  it('줄 규칙을 넘은 줄은 덩어리를 빼지 않고, 맞는 덩어리가 모자라거나 줄 신뢰도가 60 미만이면 구하지 않는다', () => {
    const kept = [{ text: 'API', confidence: 42 }, { text: '응답', confidence: 96 }, { text: '시간', confidence: 93 }];
    expect(pickReadLine({ text: 'API 응답 시간', confidence: 78, tokens: kept }, 'short')).toBe('API 응답 시간');
    const photo = [{ text: '유', confidence: 92 }, { text: '티카', confidence: 74 }, { text: '땐트는', confidence: 66 }, { text: 'fe]', confidence: 46 }, { text: '벤', confidence: 22 }, { text: '4', confidence: 82 }];
    expect(pickReadLine({ text: photo.map((token) => token.text).join(' '), confidence: 64, tokens: photo }, 'short')).toBeNull();
    const slogan = [{ text: '함께', confidence: 93 }, { text: 'Aw', confidence: 20 }, { text: '끌까지', confidence: 85 }, { text: '간다', confidence: 90 }];
    expect(pickReadLine({ text: '함께 Aw 끌까지 간다', confidence: 54, tokens: slogan }, 'short')).toBeNull();
    expect(pickReadLine({ text: '함께 Aw 끌까지 간다', confidence: 62, tokens: slogan }, 'short')).toBe('함께 끌까지 간다');
  });

  it('구하기 문턱: 낱말 꼴 덩어리 신뢰도 80 이 셋, 줄 신뢰도 60, 뺄 덩어리 신뢰도 70 미만', () => {
    const line = (confidence: number, third: number, shard: number) => {
      const tokens = [{ text: 'ne', confidence: shard }, { text: '넓은', confidence: 93 }, { text: '바위에서는', confidence: 90 }, { text: '여름마다', confidence: third }];
      return { text: tokens.map((token) => token.text).join(' '), confidence, tokens };
    };
    expect(pickReadLine(line(70, 80, 12), 'short')).toBe('넓은 바위에서는 여름마다');
    expect(pickReadLine(line(70, 79, 12), 'short')).toBeNull();
    expect(pickReadLine(line(60, 80, 12), 'short')).toBe('넓은 바위에서는 여름마다');
    expect(pickReadLine(line(59, 80, 12), 'short')).toBeNull();
    expect(pickReadLine(line(70, 80, 69), 'short')).toBe('넓은 바위에서는 여름마다');
    expect(pickReadLine(line(70, 80, 70), 'short')).toBe('ne 넓은 바위에서는 여름마다');
  });
});

describe('dropLayerLines: 글 층에 이미 있는 줄 버리기', () => {
  it('글 층에 든 줄과 빈 줄을 버리고 새 줄만 남긴다', () => {
    expect(dropLayerLines('은 빛 마을 둘러 보기\n본문 첫 줄\n1\n둘러', '은빛마을 둘러보기\n1')).toBe('본문 첫 줄');
  });

  it('글 층이 빈칸뿐이면 읽은 글을 그대로 둔다', () => {
    expect(dropLayerLines('읽은 줄\n둘러', '   \n ')).toBe('읽은 줄\n둘러');
  });

  it('NFD 로 쪼갠 글 층도 NFC 로 붙여 비교한다', () => {
    expect(dropLayerLines('고정하기\n남는 줄', '고정하기'.normalize('NFD'))).toBe('남는 줄');
  });

  it('읽은 글의 빈 줄은 버린다', () => {
    expect(dropLayerLines('가나다\n\n라마바', '제목')).toBe('가나다\n라마바');
  });

  it('글 층을 다시 읽다 틀린 줄도 버린다', () => {
    expect(dropLayerLines('교 정하기\n끝까지 함끼 간다 =\n본문 줄입니다', '고정하기\n끝까지 함께 간다')).toBe('본문 줄입니다');
  });

  it('글 층의 낱말을 조금 나눠 가진 본문 줄은 남긴다', () => {
    expect(dropLayerLines('산책길 끝에는 쉼터가 있다', '푸른내 산책길 안내')).toBe('산책길 끝에는 쉼터가 있다');
  });
});
