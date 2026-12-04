Added
- 첨부(#1937 단계 2)의 변환기를 더한다: 그림 글자 인식(tesseract.js 7, 한국어와 영어 두 번 읽기)과 PDF 글 추출(pdfjs-dist 6.5). 변환 패키지는 Memento 와 함께 설치되지 않고, 켜려는 사용자가 `npm install --prefix ~/.memento/attachment-modules ...` 로 따로 설치한다. docker 는 빌드 인자 `MEMENTO_ATTACHMENT_MODULES=1`(기본 꺼짐). `remember` 에는 아직 연결하지 않아 동작은 그대로다 (#1937)
