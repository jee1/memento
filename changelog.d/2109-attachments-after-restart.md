Fixed
- Docker 컨테이너를 다시 띄운 뒤 그림, PDF, 소리 첨부가 `attachment_conversion_failed` 로 실패하던 문제를 고쳤다. 시작 스크립트가 데이터 폴더 안의 권한을 바꾸지 않고, 이미 넓어진 첨부 임시 폴더는 서버가 0700 으로 되돌린다 (#2109).
