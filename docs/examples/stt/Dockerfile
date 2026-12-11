# 받아쓰기 사이드카 예시 이미지(#1937 단계 4, spec 19.6). 절차는 같은 폴더 README.md 의 「docker」.
# 받아쓰기 옵션은 stt.py 한 곳에 있고, stt_sidecar.py 가 요청마다 그것을 돌린다.
FROM python:3.12-slim

# PyAV 19 는 faster-whisper 1.2.1 과 맞지 않는다(spec 12.5)
RUN pip install --no-cache-dir faster-whisper==1.2.1 'av<19'

RUN useradd --system --uid 1001 --create-home stt && mkdir -p /opt/hf && chown stt /opt/hf
ENV HF_HOME=/opt/hf
USER stt

# 모델은 이미지를 지을 때 받는다. 사이드카는 바깥으로 나가는 길이 없는 내부 망에서 돈다.
# 빈 값으로 지으면 받지 않는다(모델 캐시를 /opt/hf/hub 에 따로 연결할 때)
ARG STT_MODELS="large-v3"
RUN set -e; for model in $STT_MODELS; do python -c 'import sys; from faster_whisper import download_model; download_model(sys.argv[1])' "$model"; done
ENV HF_HUB_OFFLINE=1

WORKDIR /app
COPY stt.py stt_sidecar.py /app/
CMD ["python", "/app/stt_sidecar.py"]
