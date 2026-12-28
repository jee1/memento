Fixed
- 글자가 없는 사진을 첨부하면 글자 인식(OCR)이 무늬를 글자로 읽어 기억 본문에 넣던 것을 고친다. 글자도 설명도
  없는 그림은 `attachment_conversion_empty` 로 거절한다. 그림의 변환기 문자열은 `ocr:tesseract.js-7.0.0r2/kor+eng` 다 (#2191)
