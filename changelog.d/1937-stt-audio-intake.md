Added
- `remember` 가 소리 첨부(WAV, FLAC, OGG, MP3, M4A)를 받아 기억을 바로 만들고 받아쓰기 작업을 대기열에 넣는다. 크기와 길이 상한(`MEMENTO_STT_MAX_BYTES`, `MEMENTO_STT_MAX_SECONDS`), 같은 소리 다시 보내기 막기, `recall` 첨부 칸과 주입 줄의 받아쓰기 상태를 더한다. 받아쓰기 명령(`MEMENTO_STT_COMMAND`)을 두지 않은 기본 설치는 소리를 받지 않고, 첨부가 꺼진 설치의 동작은 그대로다 (#1937)
