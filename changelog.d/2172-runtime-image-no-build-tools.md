Changed
- Docker 실행 이미지에 컴파일 도구(python3, make, g++, cmake, build-essential, libsqlite3-dev)와 wget 을 넣지 않는다. 의존성은 별도 단계에서 설치해 결과만 옮긴다. `sqlite3` CLI 와 `git` 은 남는다
- `MEMENTO_STT_COMMAND`, `MEMENTO_IMAGE_DESCRIBE_COMMAND` 등이 컨테이너 안의 `python3` 나 `wget` 을 쓰던 설치는 그 명령이 실패한다. node 클라이언트나 옆 컨테이너로 바꾼다 (#2172)
