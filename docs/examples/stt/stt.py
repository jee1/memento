#!/usr/bin/env python3
"""Memento 받아쓰기 예시 명령(#1937 단계 4, spec 19.5).

서버가 맨 끝 인자로 소리 사본의 절대 경로를 붙인다. 받아쓴 글을 UTF-8 로 표준 출력에 쓰고 0 으로 끝난다.
기본은 large-v3, 한국어, VAD 끔, 앞 글 이어 받기 끔, 프롬프트 없음이다(spec 12.5 의 C).
VAD 는 소리 크기가 고른 녹음기 파일에서 말소리를 잘라 끈다. 화자 분리는 하지 않는다(spec 13절).
--light 는 large-v3-turbo(메모리 약 2.1GB)로 돌린다. 합성 한국어 측정에서 기준 0.8 에 못 미쳤다(0.773).
받아쓴 segment 는 내보내기 전에 끝에 지어낸 줄을 거른다(spec 12.5). --no-tail-filter 면 거르지 않는다.
"""
import argparse
import os
import re
import sys
import unicodedata

# 받아쓰는 동안 네트워크로 가지 않는다. 모델은 설치 때 미리 받는다(README.md)
os.environ.setdefault("HF_HUB_OFFLINE", "1")

# 한국어 꼴이다. 다른 언어로 쓰려면 낱말을 따로 맞춘다
STRONG_FORM = re.compile(r"자막|by[가-힣a-z]{2,}|시청해주셔서|구독|좋아요|다음영상|(mbc|kbs|sbs|ytn|jtbc)뉴스")
KNOWN_FORM = re.compile(
    r"자막|번역|제작|구독|시청|좋아요|다음영상|영상제공|영상편집|광고를포함|후원|알림설정|(mbc|kbs|sbs|ytn|jtbc)뉴스|by[가-힣a-z]{2,}"
)
THANKS = ("감사합니다", "고맙습니다")


def _plain(text: str) -> str:
    return re.sub(r"[^0-9a-z가-힣]", "", unicodedata.normalize("NFC", text).lower())


def drop_tail_hallucinations(segments):
    """끝에 지어낸 줄(「한글자막 by …」, 「감사합니다」)을 거른다(spec 12.5 의 Z3b).

    segment 는 start, end, text 를 가진 것의 목록이고 남길 segment 의 목록을 돌려준다. 말이 빈 segment 는 버린다.
    segment 마다 아래 중 하나면 지운다.
    1. 길이 25초 이상이고 글자가 초당 0.8자 미만(30초 창 하나를 지어낸 줄로 채운 꼴)
    2. 15자 이하이고 강한 자막꼴
    3. 맨 끝 segment 이고 15자 이하이며 알려진 꼴(「감사합니다」 한마디 포함)
    """
    spoken = [segment for segment in segments if segment.text.strip()]
    kept = []
    for index, segment in enumerate(spoken):
        plain = _plain(segment.text)
        duration = segment.end - segment.start
        short = len(plain) <= 15
        thin_window = duration >= 25 and len(plain) / duration < 0.8
        subtitle = short and STRONG_FORM.search(plain) is not None
        known_tail = (
            index == len(spoken) - 1
            and short
            and (KNOWN_FORM.search(plain) is not None or plain in THANKS)
        )
        if not (thin_window or subtitle or known_tail):
            kept.append(segment)
    return kept


def main() -> int:
    parser = argparse.ArgumentParser(description="Memento 받아쓰기 예시 명령")
    parser.add_argument("--light", action="store_true", help="large-v3-turbo 로 돌린다(가벼운 대안, 정확도 기준 미달)")
    parser.add_argument("--no-tail-filter", action="store_true", help="끝에 지어낸 줄을 거르지 않는다(spec 12.5)")
    parser.add_argument("--threads", type=int, default=4, help="CPU 스레드 수(기본 4)")
    parser.add_argument("audio", help="서버가 붙이는 소리 사본 경로")
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    options = {"language": "ko", "vad_filter": False, "condition_on_previous_text": False, "beam_size": 5}
    if args.light:
        model = WhisperModel("large-v3-turbo", device="cpu", compute_type="int8", cpu_threads=args.threads)
        # VAD 를 끈 turbo 는 조용한 곳에 짧은 글을 지어내기도 해 그 구간을 건너뛴다(spec 12.5 의 CH)
        options.update(hallucination_silence_threshold=2, word_timestamps=True)
    else:
        model = WhisperModel("large-v3", device="cpu", compute_type="int8", cpu_threads=args.threads)

    segments, _info = model.transcribe(args.audio, **options)
    segments = list(segments)
    if not args.no_tail_filter:
        segments = drop_tail_hallucinations(segments)
    sys.stdout.reconfigure(encoding="utf-8")
    for segment in segments:
        text = segment.text.strip()
        if text:
            sys.stdout.write(text + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
