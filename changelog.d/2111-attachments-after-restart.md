Fixed
- Docker 컨테이너를 다시 띄운 뒤 그림, PDF, 소리 첨부가 `attachment_conversion_failed` 로 실패하던 문제를 고쳤다. 시작 스크립트가 데이터 폴더 안의 권한을 바꾸지 않고(서버 사용자 것인 DB 파일에 빠진 주인 쓰기 비트만 되돌린다), 이미 넓어진 첨부 임시 폴더는 서버가 0700 으로 되돌린다 (#2109, #2111).
- Docker 시작 스크립트가 데이터 폴더의 주인을 기동마다 컨테이너 사용자로 바꾸지 않는다. root 로 띄우면 서버가 만든 파일이 root 소유로 남는다. 데이터 폴더에 쓸 수 없거나 DB, `-wal`, `-shm`, 서버가 쓰는 폴더(`tmp`, `backups`, `quarantine`)의 주인이 다르면 그 파일과 고치는 명령을 기동 로그에 적는다. 서버를 띄우는 사용자를 바꾸는 설치(예: root 에서 기본 uid 1001 로)는 서버를 멈춘 뒤 데이터 폴더 전체의 주인을 새 사용자로 한 번 맞춘다: `docker compose run --rm --no-deps --user 0 --entrypoint chown memento-mcp-server -R 1001:1001 /app/data` (#2109, #2111).
- Docker 서버를 root 로 띄워 쓰던 설치는 올린 뒤 서버를 멈추고 데이터 폴더 전체의 주인을 한 번 맞춰야 첨부가 된다.
  예전 시작 스크립트가 기동마다 데이터 폴더의 주인을 uid 1001 로 바꿔 놓았기 때문이다:
  `docker compose run --rm --no-deps --user 0 --entrypoint chown memento-mcp-server -R 0:0 /app/data` (#2109, #2111).
- Docker 설치에서 DB, `-wal`, `-shm` 을 링크로 둔 경우 시작 스크립트는 빠진 쓰기 비트를 자동으로 되돌리지 않는다. 쓸 수 없으면 기동 로그에 링크 대상을 적는다 (#2115).
