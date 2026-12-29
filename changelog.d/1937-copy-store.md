Added
- `MEMENTO_ATTACHMENT_STORE_MAX_BYTES` 를 켜면 `remember` 가 첨부 파일의 복사본을 보관 폴더에 만든다. 기본은 꺼짐이고 끈 설치는 그대로다.
  응답의 첨부 칸에 `stored` 를 싣고, 상한보다 커서 두지 않은 파일은 `stored_notice` 로 알린다. 디스크 여유가 모자라면
  `attachment_storage_full` 로 거절하고 기억도 만들지 않는다. 이미 보관한 파일과 같은 첨부는 여유가 모자라도 받는다. 복사본은 그 파일을 쓰는 기억이 모두 지워지면 함께 지운다 (#1937)
