Changed
- 서버의 DB 연결을 `secure_delete = FAST` 로 연다. 고쳐 쓰거나 지운 행의 옛 값이 DB 파일 빈 공간에 남지 않는다(I/O 추가 없음) (#1937)
