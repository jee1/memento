Added
- 소리 첨부 받아쓰기를 실제로 돌린다. `MEMENTO_STT_COMMAND` 명령을 셸 없이 띄우고(허용한 env 만 넘김, 낮은 우선순위, 시간 상한 `MEMENTO_STT_TIME_FACTOR`), 받아쓴 글을 기억 본문의 「받아쓰는 중」 줄 자리에 넣고 임베딩과 관계 추출을 다시 돈다. 실패하면 본문에 실패 코드 줄이 들어가고 `job_run` 에 `attachment_transcription` 한 줄이 남는다. 명령 예시와 설치 문서는 `docs/examples/stt/` 다. 명령을 두지 않은 설치의 동작은 그대로다 (#1937)
