Fixed
- 글자가 없는 사진을 첨부하면 글자 인식(OCR)이 무늬를 글자로 읽어 기억 본문에 넣던 문제를 고친다. 글자도 설명도
  없는 그림은 `attachment_conversion_empty` 로 거절한다. 그림의 변환기 문자열은 `ocr:tesseract.js-7.0.0r2/kor+eng` 다.
  아주 짧은 표지나 흐린 간판만 있는 그림은 글자가 보여도 거절하기도 하므로 `description` 을 함께 넣는다. 그림의 줄을 버리고 저장하면 `remember` 응답에 버린 줄 수
  `image_dropped_lines` 와, `description` 이 없고 서버 그림 설명 작업도 없을 때 안내 `image_dropped_notice` 를 더한다 (#2191)
