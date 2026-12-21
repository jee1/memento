Added
- `remember` 가 스캔형 PDF 의 글 층 없는 쪽을 글자 인식으로 읽어 본문에 쪽 순서대로 넣는다. 기본은 꺼짐이고 `MEMENTO_ATTACHMENT_PDF_OCR_MAX_PAGES`(0~12)로 켠다. 읽은 쪽과 빠진 쪽 수를 본문 끝 줄과 응답의 `ocr_pages` 로 알린다. docker 는 `mem_limit` 1.75g 이상을 권한다 (#1937)
