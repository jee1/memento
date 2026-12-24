Changed
- Docker 실행 이미지에 컴파일 도구(python3, make, g++, cmake, build-essential, libsqlite3-dev)와 git, wget 을 넣지 않는다. 의존성은 별도 단계에서 설치해 결과만 옮긴다. `sqlite3` CLI 는 남는다
