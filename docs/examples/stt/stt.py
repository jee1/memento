#!/usr/bin/env python3
"""Memento 받아쓰기 예시 명령(#1937 단계 4, spec 19.5).

서버가 맨 끝 인자로 소리 사본의 절대 경로를 붙인다. 받아쓴 글을 UTF-8 로 표준 출력에 쓰고 0 으로 끝난다.
기본은 large-v3, 한국어, VAD 끔, 앞 글 이어 받기 끔, 프롬프트 없음이다(spec 12.5 의 C).
VAD 는 소리 크기가 고른 녹음기 파일에서 말소리를 잘라 끈다. 화자 분리는 하지 않는다(spec 13절).
--light 는 large-v3-turbo(메모리 약 2.1GB)로 돌린다. 합성 한국어 측정에서 기준 0.8 에 못 미쳤다(0.773).
"""
import argparse
import os
import sys

# 받아쓰는 동안 네트워크로 가지 않는다. 모델은 설치 때 미리 받는다(README.md)
os.environ.setdefault("HF_HUB_OFFLINE", "1")

from faster_whisper import WhisperModel  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description="Memento 받아쓰기 예시 명령")
    parser.add_argument("--light", action="store_true", help="large-v3-turbo 로 돌린다(가벼운 대안, 정확도 기준 미달)")
    parser.add_argument("--threads", type=int, default=4, help="CPU 스레드 수(기본 4)")
    parser.add_argument("audio", help="서버가 붙이는 소리 사본 경로")
    args = parser.parse_args()

    options = {"language": "ko", "vad_filter": False, "condition_on_previous_text": False, "beam_size": 5}
    if args.light:
        model = WhisperModel("large-v3-turbo", device="cpu", compute_type="int8", cpu_threads=args.threads)
        # VAD 를 끈 turbo 는 조용한 곳에 짧은 글을 지어내기도 해 그 구간을 건너뛴다(spec 12.5 의 CH)
        options.update(hallucination_silence_threshold=2, word_timestamps=True)
    else:
        model = WhisperModel("large-v3", device="cpu", compute_type="int8", cpu_threads=args.threads)

    segments, _info = model.transcribe(args.audio, **options)
    sys.stdout.reconfigure(encoding="utf-8")
    for segment in segments:
        text = segment.text.strip()
        if text:
            sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
