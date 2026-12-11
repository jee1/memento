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
| large-v3, VAD 끔(기본) | 0.794 / 0.876 | 0.818 | 126~180초 | 6.0GB |
| large-v3-turbo, VAD 끔, 무음 구간 건너뜀(`--light`) | 0.794 / 0.876 | 0.773(기준 0.8 미달) | 95~100초 | 2.1GB |

- 공개 자료 값은 기준 0.8 에 대어 본다. 사전 등록 채점은 둘 다 미달이다. 고친 채점은 앞 표본을 본 뒤 한글로 읽은 수와 단위를 같게 보도록 규칙을 고치고, 새 표본으로 한 번 잰 값이다.
- VAD 를 켜지 않는다. 소리 크기가 내내 고른 녹음기 파일에서 VAD 가 말소리를 통째로 잘라 빈 글이 나왔다.
- `initial_prompt` 를 쓰지 않는다. 실제 녹음에서 프롬프트 문장을 받아쓴 글에 내고 반복했다.
- 실제 녹음(멀리서 잡힌 대화, 잡음)에서는 이 표보다 낮다. 측정 수와 한계는 spec 12.5 에 있다.
- 숫자, 영문 식별자, 금액을 자주 틀린다. 중요한 번호와 날짜는 `remember` 의 첨부 `description` 에 적는다.

## 쓰기 전에 알아 둘 것

- 메모리: 기본 예시 자식이 4.1~6.0GB 다. 서버와 그림 변환 자식이 함께 돌기도 해 기계에 8GB 이상 여유가 든다. DB 하나에 받아쓰기는 하나씩만 돈다.
- 오래 떠 있는 서버(HTTP 서버)에서 켠다. stdio 세션처럼 짧게 떴다 지는 서버에서는 긴 소리가 세 번 끊겨 `attachment_transcription_interrupted` 로 끝나기도 한다.
- 같은 DB 를 컨테이너와 호스트가 함께 여는 설정은 권하지 않는다. 한쪽이 죽으면 다른 쪽의 남은 받아쓰기 자식을 끝내지 못한다.
- macOS 는 `/proc` 가 없어 서버가 죽고 다시 뜨면 받아쓰기가 한동안 둘 돌기도 한다.
- docker 설치는 컨테이너가 호스트 명령을 부를 수 없어 아직 소리를 받지 않는다. 받아쓰기 컨테이너 예시는 따로 나온다.
- 받아쓰기를 기다리는 동안 원본 바이트 사본이 `<DB 폴더>/tmp/stt-spool/` 에 있다(0700, 대기열 10개). DB 폴더째 복사하는 백업에 실리기도 한다. 끝나거나 기억을 지우면 지운다.
- 기억을 지웠다 되살리면 받아쓰기는 이어지지 않는다. 본문에 「받아쓰기: 받아쓰는 중」 줄이 남고 상태는 `cancelled` 다. 다시 받아쓰려면 같은 파일로 `remember` 를 부른다.

## 개인정보

- Memento 는 소리 바이트를 밖으로 보내지 않는다. 명령이 바이트를 어디로 보내는지(이 PC 의 모델이나 클라우드)는 운영자가 고른 명령에 달렸다. 이 예시는 이 PC 에서만 돈다.
- 받아쓴 글은 기억 본문이다. 관계 추출, 대체 판정, 요약을 켰으면 그 LLM 제공자로 간다(그림 글과 같다).
- 이 예시에는 화자 분리가 없고, Memento 는 화자 분리 인자를 넘기지 않는다. 운영자가 자기 명령에 화자 분리를 넣는 일은 막지 못한다. 녹음 속 사람이 말한 이름은 받아쓴 글에 그대로 남는다.
- 받아쓴 글과 사본 경로는 서버 로그와 `job_run` 에 남지 않는다. `job_run` 에는 `attachment_transcription` 으로 성공 여부, 걸린 시간, 소리 초, 실패 코드만 남는다.
