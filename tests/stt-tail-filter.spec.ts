import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * #1937 단계 4: 받아쓰기 예시 명령의 끝 지어낸 줄 거르기(docs/examples/stt/stt.py, spec 12.5 의 Z3d).
 * 시험 글은 지어낸 것과 공개 자료에서 본 꼴만 쓴다. 가짜 faster_whisper 로 stt.py 를 끝까지 돌려 배선도 본다.
 */
const STT = join(process.cwd(), 'docs/examples/stt/stt.py');
const hasPython = spawnSync('python3', ['--version']).status === 0;
// CI 에서는 python3 가 없으면 건너뛰지 않고 실패한다
const skipWithoutPython = !hasPython && !['1', 'true'].includes(process.env.CI ?? '');

type Seg = [number, number, string];

const HARNESS = String.raw`
import importlib.util, json, sys, types
spec = importlib.util.spec_from_file_location("stt", sys.argv[1])
stt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stt)
segments = [types.SimpleNamespace(start=a, end=b, text=t) for a, b, t in json.load(sys.stdin)]
print(json.dumps([s.text for s in stt.drop_tail_hallucinations(segments)], ensure_ascii=False))
`;

function filter(segments: Seg[]): string[] {
  const run = spawnSync('python3', ['-I', '-B', '-c', HARNESS, STT], { input: JSON.stringify(segments), encoding: 'utf-8' });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as string[];
}

const speech = (index: number, text = '오늘 회의에서 일정을 다시 정하기로 했습니다.'): Seg => [index * 5, index * 5 + 4.5, text];

describe.skipIf(skipWithoutPython)('drop_tail_hallucinations', () => {
  it('끝의 「한글자막 by …」와 「자막 제공 …」 꼴을 지운다(30초 창, 규칙 1 과 2)', () => {
    expect(filter([speech(0), [5, 35, '한글자막 by 홍길동']])).toEqual([speech(0)[2]]);
    expect(filter([speech(0), [5, 35, '자막 제공 배달']])).toEqual([speech(0)[2]]);
  });

  it('규칙 1: 25초 이상이고 글자가 초당 0.8자 미만이면 내용과 상관없이 지운다', () => {
    expect(filter([speech(0), [5, 35, '오늘도 수고하셨습니다']])).toEqual([speech(0)[2]]);
  });

  it('규칙 1 경계: 정확히 25초에 초당 0.8자는 남기고, 그 아래는 지운다', () => {
    expect(filter([[0, 25, '가'.repeat(20)]])).toEqual(['가'.repeat(20)]);
    expect(filter([[0, 25, '가'.repeat(19)]])).toEqual([]);
    expect(filter([[0, 24.9, '가'.repeat(5)]])).toEqual(['가'.repeat(5)]);
  });

  it('25초가 넘어도 글자가 촘촘한 segment 는 남긴다', () => {
    const dense = '긴 회의록을 한 번에 이어서 읽은 말입니다 '.repeat(2).trim();
    expect(filter([[0, 28, dense], speech(6)])).toEqual([dense, speech(6)[2]]);
  });

  it('규칙 2: 15자 이하이고 강한 자막꼴이면 끝이 아닌 자리에서도 지운다', () => {
    expect(filter([[0, 3, '한글자막 By 홍길동'], speech(1)])).toEqual([speech(1)[2]]);
    expect(filter([[0, 3, '자막 제작 홍길동'], speech(1)])).toEqual([speech(1)[2]]);
    expect(filter([[0, 3, '한글자막 by 홍길동'.normalize('NFD')], speech(1)])).toEqual([speech(1)[2]]);
    expect(filter([[0, 3, '시청해주셔서 감사합니다'], speech(1)])).toEqual([speech(1)[2]]);
    expect(filter([[0, 3, 'MBC 뉴스 김아무개입니다'], speech(1)])).toEqual([speech(1)[2]]);
  });

  it('규칙 2 경계: 정확히 15자는 지우고 16자는 남긴다', () => {
    expect(filter([[0, 3, `자막제공${'가'.repeat(11)}`], speech(1)])).toEqual([speech(1)[2]]);
    expect(filter([[0, 3, `자막제공${'가'.repeat(12)}`], speech(1)])).toEqual([`자막제공${'가'.repeat(12)}`, speech(1)[2]]);
  });

  it('「좋아요」, 「구독」은 일상 말이라 끝이 아닌 자리에서는 남기고, 끝에서는 지운다', () => {
    expect(filter([[0, 2, '네, 좋아요.'], speech(1)])).toEqual(['네, 좋아요.', speech(1)[2]]);
    expect(filter([[0, 2, '구독료가 얼마예요'], speech(1)])).toEqual(['구독료가 얼마예요', speech(1)[2]]);
    expect(filter([speech(0), [5, 8, '구독과 좋아요 부탁드립니다']])).toEqual([speech(0)[2]]);
  });

  it('끝에 지어낸 줄이 둘이면 앞 줄도 끝 줄로 본다', () => {
    expect(filter([speech(0), [5, 7, '감사합니다.'], [7, 37, '한글자막 by 홍길동']])).toEqual([speech(0)[2]]);
  });

  it('실제로 말한 「자막 넣어 줘」, 「stand by me」, 「bypass」는 가운데에서 지우지 않는다', () => {
    for (const said of ['자막 넣어 줘', 'stand by me', 'bypass', '다음 영상 보자']) {
      expect(filter([[0, 2, said], speech(1)])).toEqual([said, speech(1)[2]]);
    }
  });

  it('끝에서도 「stand by me」, 「bypass」는 남기고 「자막 넣어 줘」는 알려진 꼴이라 지운다', () => {
    expect(filter([speech(0), [5, 8, 'stand by me']])).toEqual([speech(0)[2], 'stand by me']);
    expect(filter([speech(0), [5, 8, 'bypass']])).toEqual([speech(0)[2], 'bypass']);
    expect(filter([speech(0), [5, 8, '자막 넣어 줘']])).toEqual([speech(0)[2]]);
  });

  it('15자를 넘는 문장에 든 자막 낱말은 남긴다', () => {
    const sentence = '이 영상은 자막을 넣는 방법을 설명하는 내용입니다';
    expect(filter([[0, 6, sentence]])).toEqual([sentence]);
  });

  it('규칙 3: 맨 끝의 「감사합니다」 한마디와 알려진 짧은 꼴을 지운다', () => {
    expect(filter([speech(0), [5, 7, '감사합니다.']])).toEqual([speech(0)[2]]);
    expect(filter([speech(0), [5, 7, '고맙습니다']])).toEqual([speech(0)[2]]);
    expect(filter([speech(0), [5, 8, '시청 감사합니다']])).toEqual([speech(0)[2]]);
  });

  it('규칙 3 경계: 끝의 정확히 15자 알려진 꼴은 지우고 16자는 남긴다', () => {
    expect(filter([speech(0), [5, 8, `시청${'가'.repeat(13)}`]])).toEqual([speech(0)[2]]);
    expect(filter([speech(0), [5, 8, `시청${'가'.repeat(14)}`]])).toEqual([speech(0)[2], `시청${'가'.repeat(14)}`]);
  });

  it('끝이 아닌 자리의 「감사합니다」와 「시청」 같은 약한 낱말은 남긴다', () => {
    expect(filter([[0, 2, '감사합니다.'], speech(1)])).toEqual(['감사합니다.', speech(1)[2]]);
    expect(filter([[0, 3, '시청 감사합니다'], speech(1)])).toEqual(['시청 감사합니다', speech(1)[2]]);
  });

  it('끝 segment 가 「감사합니다」로 시작하는 더 긴 말이면 남긴다', () => {
    const last: Seg = [5, 9, '감사합니다 여러분 다음 주에 뵙겠습니다'];
    expect(filter([speech(0), last])).toEqual([speech(0)[2], last[2]]);
  });

  it('끝의 「감사합니다」로 시작하는 15자 이하 더 긴 말도 남긴다', () => {
    expect(filter([speech(0), [5, 8, '감사합니다 여러분']])).toEqual([speech(0)[2], '감사합니다 여러분']);
  });

  it('끝의 영상 제공, 번역 낱말이 든 15자 이하 말은 지운다', () => {
    expect(filter([speech(0), [5, 8, '영상 제공 배달']])).toEqual([speech(0)[2]]);
    expect(filter([speech(0), [5, 8, '번역 홍길동']])).toEqual([speech(0)[2]]);
  });

  it('빈 목록과 말이 빈 segment 는 빈 목록이 된다', () => {
    expect(filter([])).toEqual([]);
    expect(filter([[0, 3, '  ']])).toEqual([]);
  });

  it('segment 가 하나뿐일 때도 같은 규칙이다', () => {
    expect(filter([speech(0)])).toEqual([speech(0)[2]]);
    expect(filter([[0, 30, '한글자막 by 홍길동']])).toEqual([]);
    expect(filter([[0, 2, '감사합니다']])).toEqual([]);
  });

  it('진짜 말 사이에 끼어도 규칙에 안 걸린 말은 순서대로 남는다', () => {
    const middle = [speech(0), speech(1, '다음 안건으로 넘어가겠습니다.'), speech(2)];
    expect(filter(middle)).toEqual(middle.map((segment) => segment[2]));
  });
});

describe.skipIf(skipWithoutPython)('stt.py 끝에서 끝까지(가짜 faster_whisper)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stt-tail-'));
    mkdirSync(join(dir, 'faster_whisper'));
    writeFileSync(
      join(dir, 'faster_whisper', '__init__.py'),
      String.raw`
import os, types
class WhisperModel:
    def __init__(self, name, **kwargs):
        open(os.path.join(os.path.dirname(__file__), "..", "model.txt"), "a").write(name + "\n")
    def transcribe(self, path, **options):
        segments = (types.SimpleNamespace(start=a, end=b, text=t) for a, b, t in [
            (0, 4, " 오늘 일정을 정했습니다. "),
            (4, 34, "한글자막 by 홍길동"),
        ])
        return segments, None
`,
    );
    writeFileSync(join(dir, 'audio.wav'), 'x');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(extraArgs: string[] = []) {
    return spawnSync('python3', [STT, ...extraArgs, join(dir, 'audio.wav')], {
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '', PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1' },
    });
  }

  it('기본과 가벼운 대안(--light)이 같은 거르기를 거친다', () => {
    for (const args of [[], ['--light']]) {
      const result = run(args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('오늘 일정을 정했습니다.\n');
    }
    expect(readFileSync(join(dir, 'model.txt'), 'utf-8')).toBe('large-v3\nlarge-v3-turbo\n');
  });

  it('--no-tail-filter 면 거르지 않는다(기본과 --light 모두)', () => {
    for (const args of [['--no-tail-filter'], ['--light', '--no-tail-filter']]) {
      const result = run(args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('오늘 일정을 정했습니다.\n한글자막 by 홍길동\n');
    }
  });
});
