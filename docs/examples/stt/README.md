# 소리 받아쓰기 명령 예시

`remember` 에 소리 파일(WAV, FLAC, OGG, MP3, M4A)을 붙이면 Memento 는 기억을 바로 만들고, 받아쓴 글은 몇 분 뒤 그 기억 본문에 넣는다(#1937 단계 4). 받아쓰기는 서버 밖 명령이 한다. 이 폴더의 `stt.py` 는 그 명령의 예시로, 이 PC 에서 faster-whisper 로 받아쓴다. 설계는 [spec 19절](../../../specs/682-1937-attachment-memory/spec.md)이다.

## 명령 계약

- `MEMENTO_STT_COMMAND` 는 JSON 문자열 배열이나 실행 파일 절대 경로 하나다. 첫 칸은 절대 경로여야 한다(PATH 에서 찾지 않는다). 셸을 거치지 않고 공백으로 나누지 않는다.
- 서버는 맨 끝 인자로 소리 사본의 절대 경로 하나를 붙인다. 사본 이름은 서버가 만든 무작위 이름과 확장자뿐이다.
- 명령은 받아쓴 글을 UTF-8 로 표준 출력에 쓰고 0 으로 끝난다. 표준 오류는 버린다.
- 서버는 기동 때 첫 칸이 일반 파일(심볼릭 링크는 따라간다)이고 실행 권한이 있는지 본다. 틀리면 `[CONFIG WARN]` 한 줄을 내고 소리 첨부를 받지 않는다.
- 자식 env 에는 서버 env 가운데 `PATH`, `LANG`, `LC_ALL`, `HOME`, `XDG_CACHE_HOME`, `HF_HOME`, `HF_HUB_OFFLINE`, `OMP_NUM_THREADS`, `CUDA_VISIBLE_DEVICES` 만 넘어가고, `TMPDIR` 은 서버가 정한 작업 폴더다. API 토큰, 관리자 키, LLM 키는 넘어가지 않는다. 클라우드 받아쓰기를 부르는 명령은 자기 설정 파일에서 키를 읽어야 한다.
- 표준 출력은 1MB 까지다. 넘거나, 0 아닌 값으로 끝나거나, 메모리 부족으로 죽으면 `attachment_conversion_failed`, 공백만 내면 `attachment_conversion_empty`, 시간 상한(소리 길이 × `MEMENTO_STT_TIME_FACTOR` + 120초, 기본 배수 3)을 넘으면 `attachment_conversion_timeout` 이다. 실패해도 기억은 남고 본문에 「받아쓰기: 실패(<코드>)」 줄이 들어간다. 자동으로 다시 받아쓰지 않는다.
- 명령은 자기 프로세스 묶음에서 돌고, 신호는 묶음 전체(명령이 띄운 ffmpeg 같은 손자 포함)에 간다. 시간 상한과 서버 종료는 SIGTERM, 3초 뒤 SIGKILL 이다. 표준 출력 넘침과 기억 삭제는 곧바로 SIGKILL 이라 정리 코드를 SIGTERM 처리기에만 두지 않는다. 명령이 끝나면 남은 손자는 SIGKILL 로 끝난다.

## 설치 (이 PC 에서 돌리는 기본)

저장소 밖에 venv 를 만든다. PyAV 19 는 faster-whisper 1.2.1 과 맞지 않아 `av<19` 로 고정한다. 시스템 ffmpeg 는 필요 없다.

```bash
mkdir -p ~/stt && cp docs/examples/stt/stt.py ~/stt/
python3 -m venv ~/stt/.venv
~/stt/.venv/bin/pip install faster-whisper==1.2.1 'av<19'
# 모델을 미리 받는다(약 3GB). 받아쓸 때는 네트워크로 가지 않는다
HF_HUB_OFFLINE=0 ~/stt/.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('large-v3', device='cpu', compute_type='int8')"
```

서버 env(`.env` 나 서비스 설정)에 넣는다. 경로는 자기 홈으로 바꾼다.

```bash
MEMENTO_ATTACHMENTS_ENABLED=true
MEMENTO_STT_COMMAND=["/home/me/stt/.venv/bin/python", "/home/me/stt/stt.py"]
```

서버를 다시 띄운 뒤 `remember` 에 소리를 붙이면 응답의 첨부 항목이 `transcription: 'queued'` 다. 상태는 `recall` 결과 `attachments` 칸의 `transcription` 과 `memory_injection` 첨부 줄에 보인다.

가벼운 대안은 명령 배열 끝에 `"--light"` 를 더한다(large-v3-turbo, 모델은 `WhisperModel('large-v3-turbo', ...)` 로 미리 받는다).

## 고른 설정과 측정

| 설정 | 공개 자료(FLEURS 한국어, 값 비율, 사전 등록 채점 / 고친 채점) | 합성 한국어(정답 사실) | 240초 녹음 받아쓰기(스레드 4, 중앙값) | 최대 메모리 |
|---|---|---|---|---|
| large-v3, VAD 끔(기본) | 0.794 / 0.876 | 0.818 | 126~213초 | 6.0GB |
| large-v3-turbo, VAD 끔, 무음 구간 건너뜀(`--light`) | 0.794 / 0.876 | 0.773(기준 0.8 미달) | 95~194초 | 2.1GB |

- 공개 자료 값은 기준 0.8 에 대어 본다. 사전 등록 채점은 둘 다 미달이다. 고친 채점은 앞 표본을 본 뒤 한글로 읽은 수와 단위를 같게 보도록 규칙을 고치고, 새 표본으로 한 번 잰 값이다.
- VAD 를 켜지 않는다. 소리 크기가 내내 고른 녹음기 파일에서 VAD 가 말소리를 통째로 잘라 빈 글이 나왔다.
- `initial_prompt` 를 쓰지 않는다. 실제 녹음에서 프롬프트 문장을 받아쓴 글에 내고 반복했다.
- 실제 녹음(멀리서 잡힌 대화, 잡음)에서는 이 표보다 낮다. 측정 수와 한계는 spec 12.5 에 있다.
- 숫자, 영문 식별자, 금액을 자주 틀린다. 중요한 번호와 날짜는 `remember` 의 첨부 `description` 에 적는다.

## docker (받아쓰기 사이드카)

컨테이너는 호스트 명령을 부를 수 없어, 받아쓰기는 옆 컨테이너(사이드카)가 한다. 명령 계약은 그대로다. `MEMENTO_STT_COMMAND` 를 Memento 꾸러미에 든 클라이언트 `scripts/stt-http-client.mjs` 와 사이드카 주소로 둔다. 클라이언트는 사본을 사이드카에 POST 로 흘려 보내고 받은 글을 표준 출력에 쓴다. 사이드카(`stt_sidecar.py`)는 요청마다 이 폴더의 `stt.py` 를 돌려 같은 설정(large-v3, 한국어, VAD 끔)으로 받아쓴다.

| 파일 | 하는 일 |
|---|---|
| `scripts/stt-http-client.mjs` | Memento 컨테이너 안 명령. 새 의존 없이 `node:http` 로 보낸다. 리다이렉트를 따라가지 않고, 응답 1MB 상한, 실패하면 0 아닌 코드와 고정 문구만 표준 오류에 쓴다(녹음 글, 경로를 쓰지 않는다) |
| `docs/examples/stt/stt_sidecar.py` | 사이드카 HTTP 서버(표준 라이브러리만). `POST /transcribe`, 받아쓰기는 한 번에 하나, 클라이언트가 끊기면 받아쓰는 자식을 끝낸다 |
| `docs/examples/stt/Dockerfile`, `requirements.txt` | 사이드카 이미지와 고정한 Python 꾸러미. 모델을 지을 때 받는다 |
| `docker-compose.stt.example.yml` | 사이드카 서비스와 내부 망. 기본 compose 에는 없고 켤 때만 함께 읽는다 |

켜는 순서:

1. 첨부 받는 폴더를 먼저 켠다(`docker-compose.override.example.yml` 의 첨부 블록, `MEMENTO_ATTACHMENTS_ENABLED=true`).
2. 기계에 8GB 이상 여유가 있는지 본다. 사이드카 `mem_limit` 은 7g 다(기본 예시 자식 4.1~6.0GB). Memento 컨테이너의 `mem_limit` 은 그대로 둔다. 클라이언트는 작다.
3. 사이드카 이미지를 먼저 짓는다. 이때 모델(large-v3, 약 3GB)을 받는다. 이미지는 모델을 빼고 약 750MB 다. `npm run deploy:docker` 는 Memento 이미지만 지으므로 사이드카는 이 명령으로 따로 짓는다. 다음 단계보다 먼저 짓는다.

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.stt.example.yml build stt
   ```

4. 저장소 루트 `.env` 에 compose 파일 목록을 둔다. `-f` 로 한 번만 띄우면 다음 `npm run deploy:docker` 나 `npm run docker:up` 이 이 파일 없이 Memento 컨테이너를 다시 만들어 받아쓰기가 조용히 꺼진다. 두 명령 모두 `COMPOSE_FILE` 을 따른다.

   ```bash
   COMPOSE_FILE=docker-compose.yml:docker-compose.override.yml:docker-compose.stt.example.yml
   ```

5. 함께 띄운다. Memento 컨테이너가 새 망에 붙느라 다시 만들어진다.

   ```bash
   docker compose up -d
   ```

6. 기동 로그에 `[CONFIG WARN]` 이 없고, 소리를 붙인 `remember` 응답이 `transcription: 'queued'` 인지 본다.

알아 둘 것:

- 사이드카 포트를 호스트나 밖에 열지 않는다. 사이드카에는 인증이 없어, 닿는 누구나 녹음을 보내 받아쓰게 하고 받아쓰는 일을 붙잡아 둔다. compose 예시는 `ports` 가 없고 사이드카를 `internal` 망에만 붙인다. Memento 컨테이너만 그 망에 함께 붙는다.
- 포트를 열지 않아도 같은 기계의 프로세스는 docker 브리지의 컨테이너 주소로 사이드카에 닿는다(2026-12-11 이 PC 에서 호스트가 internal 망 컨테이너에 응답을 받음). 다른 사람이 로그인하는 기계에서는 받아쓰기 사이드카를 켜지 않는다. 닿은 사람이 얻는 것은 자기가 보낸 소리의 글뿐이고, 다른 요청의 글은 받지 못한다.
- `internal` 망이라 사이드카에서 바깥으로 나가는 길이 없다. 그래서 모델은 지을 때 받고 돌 때는 `HF_HUB_OFFLINE=1` 이다. 녹음 바이트도 사이드카 밖으로 나가지 않는다.
- 사이드카는 받은 소리를 임시 파일(0600)에 쓰고 받아쓴 뒤 바로 지운다. 받아쓰는 도중 메모리 부족으로 죽으면 다시 뜰 때 남은 파일을 지운다. 받아쓴 글, 요청, 받아쓰기 자식의 표준 오류를 로그에 남기지 않는다.
- 사이드카의 크기 상한 `STT_MAX_BYTES` 는 compose 예시에서 `MEMENTO_STT_MAX_BYTES` 와 같은 값을 쓴다. 이 값은 compose 보간이라 `.env` 와 셸만 본다. 사이드카도 Memento 와 같이 1~1,024MB 로 자른다. `MEMENTO_STT_MAX_BYTES` 를 override 의 서비스 `environment` 에 두면 사이드카는 기본 200MB 그대로라, 그보다 큰 소리가 413 으로 실패한다. `.env` 에 둔다.
- 받아쓰기 자식이 메모리 부족으로 죽으면 사이드카가 507 을 주고 자기 로그(`docker compose logs stt`)에 SIGKILL 한 줄을 남긴다. Memento 쪽에는 `attachment_conversion_failed` 만 보인다.
- 사이드카에 연결하지 못하면(아직 뜨지 않았거나 다시 만들어지는 중) 클라이언트가 첫 시도부터 120초까지 2초 간격으로 다시 시도한다. 연결된 뒤의 실패(받아쓰는 도중 사이드카를 다시 만듦 등)는 다시 보내지 않는다. 실패한 기억은 다시 받아쓰지 않으므로 같은 파일로 `remember` 를 다시 부른다.
- `npm run deploy:docker` 는 Memento 만 다시 띄우고 사이드카는 건드리지 않는다. 사이드카를 멈췄거나 지웠으면 `docker compose up -d stt` 로 띄운다. 꺼진 채 두면 소리 작업마다 120초 재시도 뒤 실패로 굳는다. compose 예시가 `depends_on` 을 두지 않는 까닭은, 두면 사이드카 이미지가 없을 때 배포가 Memento 를 멈춘 채 남기기 때문이다.
- 주소는 서비스 이름(`stt`)이 아니라 고정 IP(`10.237.37.2`)다. 사이드카가 내려가 있으면 docker DNS 가 이름을 호스트의 DNS 로 넘겨, 같은 LAN 의 `stt` 기기나 위조 응답이 녹음을 받고 지어낸 글을 돌려주기도 한다. IP 는 internal 망 안으로만 간다. 서브넷 `10.237.37.0/28` 는 docker 가 저절로 나눠 주는 대역 밖이다. 사내 망이나 VPN 과 겹치면(`ip route` 로 본다) 서브넷, `ip_range`, 사이드카 `ipv4_address`, 주소를 함께 바꾼다(주소가 바뀌면 `converter` 값도 바뀐다).
- 사이드카를 멈추면(SIGTERM) 받던 소리와 받아쓰던 자식을 치우고 끝난다.
- 시간 상한은 Memento 쪽(`MEMENTO_STT_TIME_FACTOR`)이 정한다. 상한이 지나거나 기억을 지우면 서버가 클라이언트를 끝내고, 사이드카는 끊긴 연결을 보고 받아쓰기를 멈춘다. 내장 `fetch` 는 응답 머리를 300초까지만 기다려(2026-12-11 Node 24 에서 300.7초에 `UND_ERR_HEADERS_TIMEOUT`) 긴 녹음이 상한 전에 끊겨, 클라이언트는 `node:http` 를 쓴다.
- 가벼운 대안(`--light`)은 `MEMENTO_STT_COMMAND` 의 주소를 `http://10.237.37.2:8000/transcribe?light=1` 로 바꾸고, 이미지를 `--build-arg STT_MODELS=large-v3-turbo` 로 짓는다. 사이드카 env 가 아니라 주소로 고르는 까닭은, Memento 가 받아쓰기 명령 인자로 기억의 `converter` 값을 만들기 때문이다. 사이드카 안의 설정만 바꾸면 다른 모델로 받아쓴 기억도 같은 값을 가져 나중에 골라 다시 받아쓰지 못한다. 주소의 쿼리는 `light=1` 하나만 받고 다른 값은 400 이라 사이드카 명령(`STT_COMMAND`)을 직접 바꿔도 `converter` 값은 바뀌지 않는다.
- 로컬 확인(2026-12-11, 이 PC, 두 번): 합성 한국어 30.5초 표본 하나가 클라이언트에서 사이드카까지 22.3초, 23.8초에 받아써졌다(모델 올리기 포함). 사이드카 cgroup 최대 메모리는 5.85GiB, 6.45GiB 였다(모델 파일 페이지 캐시 포함). 두 번 모두 받아쓴 글 끝에 녹음에 없는 자막 문구(「한글자막 by …」) 한 줄이 붙었다. 그때는 거르기를 넣기 전이다. 이 줄이 얼마나 자주 나는지와 지금 거르는 방법은 아래 「끝에 지어낸 줄」에 있다.

## 끝에 지어낸 줄

Whisper 는 말이 끝난 뒤 조용한 끝에 녹음에 없는 줄(「한글자막 by …」, 「자막 제공 …」, 「시청해주셔서 감사합니다」, 「감사합니다」)을 붙이기도 한다. 잰 값(2026-12-11, spec 12.5):

- 공개 자료(FLEURS 한국어) 599개 중 large-v3(기본) 16개(2.7%), 고르기에 쓰지 않은 새 표본 149개 중 5개(3.4%). turbo(`--light`)는 450개 중 7개(1.6%).
- 합성 표본 12개에 끝 무음을 붙이면 늘었다. 원래 끝(1초 안쪽) 3개, 3초 6개, 10초 9개. 끝 무음이 긴 녹음일수록 자주 난다.
- Whisper 옵션으로는 못 막았다. `hallucination_silence_threshold` 는 효과가 없었고, `no_speech_threshold` 는 공개 자료와 합성에서만 듣고 실제 녹음의 말소리를 10~35% 잃었다. 끝 무음 자르기(-40dB)는 공개 자료 글자가 절반으로 줄었다.

그래서 `stt.py` 는 받아쓴 segment 를 내보내기 전에 아래 중 하나에 걸린 것을 지운다(기본과 `--light` 모두). 받아쓰기 옵션은 그대로다.

1. 길이 25초 이상이고 글자가 초당 0.8자 미만인 segment(30초 창 하나를 지어낸 줄로 채운 꼴)
2. 15자 이하이고 자막 제작자 표시(「한글자막 by …」, 「자막 제공 …」, 「자막 제작 …」처럼 자막과 by, 제공, 제작이 함께 든 것), 시청해주셔서, 방송사 뉴스(MBC, KBS, SBS, YTN, JTBC)가 든 segment. 자막이나 by 하나만으로는 지우지 않는다
3. 1, 2 를 거치고 남은 맨 끝 segment 가 15자 이하이고 자막, 구독, 좋아요, 번역, 제작, 시청, 후원, 알림 설정, 다음 영상, 영상 제공, 영상 편집, 광고를 포함, 방송사 뉴스 같은 낱말이 들었거나 「감사합니다」 「고맙습니다」 한마디인 것(끝 줄이 1이나 2 로 지워지면 그 앞 줄이 끝이 된다)

확인(spec 12.5): 새 표본 149개에서 5개가 0개로, 합성 끝 무음 변형 36개에서 19개가 0개로 줄었고 지워진 진짜 segment 는 없었다. 정답 사실 비율(합성 0.818)과 공개 자료 값 비율(0.876)은 그대로다.

남는 한계:

- 끝에서 「감사합니다」 한마디만 한 진짜 마지막 말은 지워진다. 맨 끝 15자 이하 말에 자막, 구독, 좋아요, 번역, 제작, 시청, 후원, 다음 영상 같은 낱말이 들었으면(「제작은 내일이요」, 「네 좋아요」, 「자막 넣어 줘」) 그것도 지워진다. 끝이 아닌 자리에서는 15자 이하 말이 자막 제작자 표시, 시청해주셔서, 방송사 뉴스 꼴일 때만 지워지지만(「MBC 뉴스 봤어」, 「자막 제작 어떻게 해」 같은 일상 말도 걸린다), 「자막 넣어 줘」, 「stand by me」, 「bypass」는 가운데에서 남는다.
- 규칙 1(25초 이상이고 초당 0.8자 미만)은 위치와 내용을 가리지 않는다. 긴 침묵 사이의 짧은 진짜 말이 한 segment 로 묶이면 가운데에서도 지워진다. 측정에서 지워진 진짜 segment 는 0개였지만 확률은 못 쟀다.
- 주인 녹음 20개 조각(앞 240초)에서는 거르기 전 5개 중 2개가 남았다. 그 둘이 지어낸 줄인지 말소리인지 가리지 못했다. 지워진 것 중 말소리와 겹친 것은 없었다(다른 받아쓰기 엔진으로 확인).
- 측정한 녹음은 합성(화자 하나)과 공개 자료 읽기 음성, 240초에서 잘린 실제 녹음이다. 끝이 잘리지 않은 실제 녹음은 아직 재지 못했다.
- 규칙은 한국어 꼴이다. 다른 언어로 받아쓰려면 `stt.py` 의 낱말 목록과 글자 범위(`_plain`, 숫자, 영문 소문자, 한글만 센다)를 따로 맞춘다. 일본어나 중국어 글은 글자 수가 0 으로 세어져 25초 이상 segment 가 모두 지워진다.

끄려면 명령 배열에 `"--no-tail-filter"` 를 더한다. 이 인자는 기억의 `converter` 값에 들어가 거르지 않고 받아쓴 기억과 구분된다. 이 거르기를 넣기 전에 받아쓴 기억은 같은 명령 값이라 구분되지 않는다. docker 사이드카는 `STT_COMMAND` 에 같은 인자를 더하면 꺼진다. 사이드카 주소는 `light=1` 만 받아 `converter` 값이 안 바뀌므로, docker 에서는 끈 기억과 켠 기억을 값으로 구분하지 못한다.

## 쓰기 전에 알아 둘 것

- 메모리: 기본 예시 자식이 4.1~6.0GB 다. 서버와 그림 변환 자식이 함께 돌기도 해 기계에 8GB 이상 여유가 든다. DB 하나에 받아쓰기는 하나씩만 돈다.
- 오래 떠 있는 서버(HTTP 서버)에서 켠다. stdio 세션처럼 짧게 떴다 지는 서버에서는 긴 소리가 세 번 끊겨 `attachment_transcription_interrupted` 로 끝나기도 한다.
- 같은 DB 를 컨테이너와 호스트가 함께 여는 설정은 권하지 않는다. 한쪽이 죽으면 다른 쪽의 남은 받아쓰기 자식을 끝내지 못한다.
- macOS 는 `/proc` 가 없어 서버가 죽고 다시 뜨면 받아쓰기가 한동안 둘 돌기도 한다.
- docker 설치는 컨테이너가 호스트 명령을 부를 수 없다. 받아쓰기 컨테이너(사이드카)를 함께 띄운다. 위 「docker」 절.
- 받아쓰기를 기다리는 동안 원본 바이트 사본이 `<DB 폴더>/tmp/stt-spool/` 에 있다(0700, 대기열 10개). DB 폴더째 복사하는 백업에 실리기도 한다. 끝나거나 기억을 지우면 지운다.
- 기억을 지웠다 되살리면 받아쓰기는 이어지지 않는다. 본문에 「받아쓰기: 받아쓰는 중」 줄이 남고 상태는 `cancelled` 다. 다시 받아쓰려면 같은 파일로 `remember` 를 부른다.

## 개인정보

- Memento 는 소리 바이트를 밖으로 보내지 않는다. 명령이 바이트를 어디로 보내는지(이 PC 의 모델이나 클라우드)는 운영자가 고른 명령에 달렸다. 이 예시는 이 PC 에서만 돈다.
- 받아쓴 글이 든 기억은 검색 게이트, 관계 추출, 군집 판정과 요약, 대체 판정, 절차 추출의 모델로 보내지 않는다(그림 글과 같다). 보내려면 `MEMENTO_ATTACHMENT_TEXT_EGRESS=true` 로 켠다. 원격 임베딩을 고르거나 개인 지식 Agent 를 켠 설치에서는 본문이 그 제공자로 간다.
- 이 예시에는 화자 분리가 없고, Memento 는 화자 분리 인자를 넘기지 않는다. 운영자가 자기 명령에 화자 분리를 넣는 일은 막지 못한다. 녹음 속 사람이 말한 이름은 받아쓴 글에 그대로 남는다.
- 받아쓴 글과 사본 경로는 서버 로그와 `job_run` 에 남지 않는다. `job_run` 에는 `attachment_transcription` 으로 성공 여부, 걸린 시간, 소리 초, 실패 코드만 남는다.
