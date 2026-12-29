Added
- 복사본 보관을 켠 설치에서 `recall` 의 첨부 칸이 복사본의 상태(`copy.state`)와 자리를 알린다. stdio 서버는 파일 경로,
  HTTP 서버는 내려받기 주소를 준다. 원본이 없거나 바뀌었으면 `memory_injection` 의 첨부 줄이 「복사본 있음」 으로 바뀐다.
  대시보드에 로그인하면 「기억 찾기」 에서 복사본을 내려받는다(`GET /admin/attachments/:id`). 끈 설치는 그대로다 (#1937)
